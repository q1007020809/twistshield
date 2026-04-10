import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import * as parser from "@babel/parser";
import generatorModule from "@babel/generator";
import traverseModule, { type NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { build } from "esbuild";
import JavaScriptObfuscator from "javascript-obfuscator";
import { compileSourceToBundle } from "./compiler.js";
import { downlevelToEs5, obfuscatorOptions } from "./runtime.js";

const generate = generatorModule.default;
const traverse = traverseModule.default;

interface Bundle {
	bytecode: number[];
	meta: string[];
}

interface HybridBuildOptions {
	obfuscate?: boolean;
}

interface ProtectedBundle extends Bundle {
	async: boolean;
}

interface ProtectedRecord {
	id: string;
	label: string;
	async: boolean;
}

interface SkippedRecord {
	label: string;
	reason: string;
}

interface HybridBuildReport {
	inputPath: string;
	outputPath: string;
	protectedCount: number;
	skippedCount: number;
	protected: ProtectedRecord[];
	skipped: SkippedRecord[];
}

const HYBRID_RUNTIME_NAME = "__TWISTED_HYBRID_RUNTIME__";
const HYBRID_BUNDLES_NAME = "__TWISTED_HYBRID_BUNDLES__";

function extractUserscriptHeader(source: string): string {
	const match = source.match(/^\/\/ ==UserScript==[\s\S]*?\/\/ ==\/UserScript==\s*/);
	return match?.[0] ?? "";
}

function getNodeLabel(node: t.Node, fallback: string): string {
	const loc = node.loc?.start;
	if (!loc) {
		return fallback;
	}
	return `${fallback}@${loc.line}:${loc.column}`;
}

function getPropertyLabel(key: t.Expression | t.Identifier | t.PrivateName): string {
	if (t.isIdentifier(key)) {
		return key.name;
	}
	if (t.isStringLiteral(key) || t.isNumericLiteral(key)) {
		return String(key.value);
	}
	return "anonymous";
}

function cloneIdentifierParams(
	params: Array<t.Identifier | t.Pattern | t.RestElement>,
): t.Identifier[] | null {
	const nextParams: t.Identifier[] = [];
	for (const param of params) {
		if (!t.isIdentifier(param)) {
			return null;
		}
		nextParams.push(t.identifier(param.name));
	}
	return nextParams;
}

function toFunctionExpression(
	node:
		| t.FunctionDeclaration
		| t.FunctionExpression
		| t.ArrowFunctionExpression
		| t.ObjectMethod,
): t.FunctionExpression | null {
	if ("generator" in node && node.generator) {
		return null;
	}

	const params = cloneIdentifierParams(node.params);
	if (!params) {
		return null;
	}

	const body = t.isBlockStatement(node.body)
		? (t.cloneNode(node.body, true) as t.BlockStatement)
		: t.blockStatement([t.returnStatement(t.cloneNode(node.body, true) as t.Expression)]);

	return t.functionExpression(null, params, body, false, !!node.async);
}

function collectSafetyIssues(expression: t.FunctionExpression, ownName?: string): string[] {
	const issues = new Set<string>();
	const rootExpression = t.cloneNode(expression, true);
	const file = t.file(t.program([t.expressionStatement(rootExpression)]));

	traverse(file, {
		Function(path) {
			if (path.node !== rootExpression) {
				path.skip();
			}
		},
		Identifier(path) {
			if (path.node.name === "arguments" && path.isReferencedIdentifier()) {
				issues.add("uses_arguments");
			}
			if (ownName && path.node.name === ownName && path.isReferencedIdentifier()) {
				issues.add("self_reference");
			}
		},
		Super() {
			issues.add("uses_super");
		},
		MetaProperty(path) {
			if (
				t.isIdentifier(path.node.meta, { name: "new" }) &&
				t.isIdentifier(path.node.property, { name: "target" })
			) {
				issues.add("uses_new_target");
			}
		},
	});

	return [...issues];
}

function createInvokeCall(id: string, thisExpression: t.Expression, params: t.Identifier[]) {
	return t.callExpression(
		t.memberExpression(t.identifier(HYBRID_RUNTIME_NAME), t.identifier("invoke")),
		[
			t.stringLiteral(id),
			thisExpression,
			t.arrayExpression(params.map((param) => t.identifier(param.name))),
		],
	);
}

function replaceFunctionBody(
	node: t.FunctionDeclaration | t.FunctionExpression | t.ObjectMethod,
	id: string,
	params: t.Identifier[],
) {
	node.body = t.blockStatement([returnStatementForInvoke(id, params)]);
}

function returnStatementForInvoke(id: string, params: t.Identifier[]) {
	return t.returnStatement(createInvokeCall(id, t.thisExpression(), params));
}

function createWrappedFunctionExpression(
	original: t.FunctionExpression,
	id: string,
	params: t.Identifier[],
): t.FunctionExpression {
	return t.functionExpression(
		original.id ? t.identifier(original.id.name) : null,
		params.map((param) => t.identifier(param.name)),
		t.blockStatement([returnStatementForInvoke(id, params)]),
		false,
		!!original.async,
	);
}

function createWrappedArrowExpression(
	original: t.ArrowFunctionExpression,
	id: string,
	params: t.Identifier[],
): t.ArrowFunctionExpression {
	return t.arrowFunctionExpression(
		params.map((param) => t.identifier(param.name)),
		createInvokeCall(id, t.thisExpression(), params),
		!!original.async,
	);
}

function createHybridEntry(
	transformedSource: string,
	bundles: Record<string, ProtectedBundle>,
): string {
	const serializedBundles = JSON.stringify(bundles);

	return `
import VM from "./src/vm/vm.ts";

const ${HYBRID_BUNDLES_NAME} = ${serializedBundles};
const __twistedHybridCache = Object.create(null);
const __twistedHybridDependencies = [
	globalThis,
	console,
	typeof window !== "undefined" ? window : globalThis,
];

const ${HYBRID_RUNTIME_NAME} = {
	invoke(id, thisArg, args) {
		const cached = __twistedHybridCache[id];
		if (cached) {
			return cached.apply(thisArg, args);
		}

		const bundle = ${HYBRID_BUNDLES_NAME}[id];
		if (!bundle) {
			throw new Error(\`Missing hybrid bundle: \${id}\`);
		}

		const vm = new VM(bundle.bytecode, bundle.meta, __twistedHybridDependencies);
		const protectedFunction = vm.executeSync();
		if (typeof protectedFunction !== "function") {
			throw new Error(\`Hybrid bundle did not produce a function: \${id}\`);
		}

		__twistedHybridCache[id] = protectedFunction;
		return protectedFunction.apply(thisArg, args);
	},
};

${transformedSource}
`;
}

function normalizeFunctionCandidate(
	path:
		| NodePath<t.FunctionDeclaration>
		| NodePath<t.VariableDeclarator>
		| NodePath<t.ObjectMethod>
		| NodePath<t.ObjectProperty>,
):
	| {
			label: string;
			expression: t.FunctionExpression;
			async: boolean;
			params: t.Identifier[];
			applyReplacement: (id: string) => void;
	  }
	| { label: string; skipReason: string } {
	if (path.isFunctionDeclaration()) {
		const expression = toFunctionExpression(path.node);
		const label = getNodeLabel(path.node, path.node.id?.name ?? "function");
		if (!expression) {
			return { label, skipReason: "unsupported_params_or_generator" };
		}

		const safetyIssues = collectSafetyIssues(expression, path.node.id?.name);
		if (safetyIssues.length > 0) {
			return { label, skipReason: safetyIssues.join(",") };
		}

		const params = cloneIdentifierParams(path.node.params)!;
		return {
			label,
			expression,
			async: !!path.node.async,
			params,
			applyReplacement: (id: string) => {
				replaceFunctionBody(path.node, id, params);
				path.skip();
			},
		};
	}

	if (path.isVariableDeclarator()) {
		if (!t.isIdentifier(path.node.id) || !path.node.init) {
			return {
				label: getNodeLabel(path.node, "variable"),
				skipReason: "unsupported_variable_target",
			};
		}

		const label = getNodeLabel(path.node, path.node.id.name);
		if (!t.isFunctionExpression(path.node.init) && !t.isArrowFunctionExpression(path.node.init)) {
			return { label, skipReason: "not_function_initializer" };
		}

		const expression = toFunctionExpression(path.node.init);
		if (!expression) {
			return { label, skipReason: "unsupported_params_or_generator" };
		}

		const safetyIssues = collectSafetyIssues(
			expression,
			t.isFunctionExpression(path.node.init) ? path.node.init.id?.name : undefined,
		);
		if (safetyIssues.length > 0) {
			return { label, skipReason: safetyIssues.join(",") };
		}

		const params = cloneIdentifierParams(path.node.init.params)!;
		return {
			label,
			expression,
			async: !!path.node.init.async,
			params,
			applyReplacement: (id: string) => {
				const init = path.node.init!;
				if (t.isFunctionExpression(init)) {
					path.node.init = createWrappedFunctionExpression(init, id, params);
				} else if (t.isArrowFunctionExpression(init)) {
					path.node.init = createWrappedArrowExpression(init, id, params);
				} else {
					throw new Error("Initializer changed before replacement");
				}
				path.skip();
			},
		};
	}

	if (path.isObjectMethod()) {
		if (path.node.kind !== "method") {
			return {
				label: getNodeLabel(path.node, getPropertyLabel(path.node.key)),
				skipReason: "unsupported_method_kind",
			};
		}

		const expression = toFunctionExpression(path.node);
		const label = getNodeLabel(path.node, getPropertyLabel(path.node.key));
		if (!expression) {
			return { label, skipReason: "unsupported_params_or_generator" };
		}

		const safetyIssues = collectSafetyIssues(expression);
		if (safetyIssues.length > 0) {
			return { label, skipReason: safetyIssues.join(",") };
		}

		const params = cloneIdentifierParams(path.node.params)!;
		return {
			label,
			expression,
			async: !!path.node.async,
			params,
			applyReplacement: (id: string) => {
				path.node.body = t.blockStatement([returnStatementForInvoke(id, params)]);
				path.skip();
			},
		};
	}

	if (!path.isObjectProperty()) {
		throw new Error("Unsupported candidate path");
	}

	const label = getNodeLabel(path.node, getPropertyLabel(path.node.key));
	if (!t.isFunctionExpression(path.node.value) && !t.isArrowFunctionExpression(path.node.value)) {
		return { label, skipReason: "not_function_property" };
	}

	const expression = toFunctionExpression(path.node.value);
	if (!expression) {
		return { label, skipReason: "unsupported_params_or_generator" };
	}

	const safetyIssues = collectSafetyIssues(
		expression,
		t.isFunctionExpression(path.node.value) ? path.node.value.id?.name : undefined,
	);
	if (safetyIssues.length > 0) {
		return { label, skipReason: safetyIssues.join(",") };
	}

	const params = cloneIdentifierParams(path.node.value.params)!;
	return {
		label,
		expression,
		async: !!path.node.value.async,
		params,
		applyReplacement: (id: string) => {
			const value = path.node.value;
			if (t.isFunctionExpression(value)) {
				path.node.value = createWrappedFunctionExpression(value, id, params);
			} else if (t.isArrowFunctionExpression(value)) {
				path.node.value = createWrappedArrowExpression(value, id, params);
			} else {
				throw new Error("Property value changed before replacement");
			}
			path.skip();
		},
	};
}

async function buildHybrid(
	inputPath: string,
	outputPath: string,
	options: HybridBuildOptions = {},
): Promise<HybridBuildReport> {
	const source = await readFile(inputPath, "utf-8");
	const userscriptHeader = extractUserscriptHeader(source);
	const ast = parser.parse(source, {
		sourceType: "unambiguous",
		plugins: ["jsx"],
	});

	const protectedBundles: Record<string, ProtectedBundle> = {};
	const protectedRecords: ProtectedRecord[] = [];
	const skippedRecords: SkippedRecord[] = [];
	let nextId = 0;

	const tryProtectCandidate = (
		path:
			| NodePath<t.FunctionDeclaration>
			| NodePath<t.VariableDeclarator>
			| NodePath<t.ObjectMethod>
			| NodePath<t.ObjectProperty>,
	) => {
		const candidate = normalizeFunctionCandidate(path);
		if ("skipReason" in candidate) {
			if (!candidate.skipReason.startsWith("not_function")) {
				skippedRecords.push({ label: candidate.label, reason: candidate.skipReason });
			}
			return;
		}

		try {
			const functionSource = `(${generate(candidate.expression, { comments: false }).code});`;
			const bundle = compileSourceToBundle(functionSource, options);
			const id = `f_${nextId++}`;
			protectedBundles[id] = {
				...bundle,
				async: candidate.async,
			};
			protectedRecords.push({
				id,
				label: candidate.label,
				async: candidate.async,
			});
			candidate.applyReplacement(id);
		} catch (error) {
			skippedRecords.push({
				label: candidate.label,
				reason: error instanceof Error ? error.message : String(error),
			});
		}
	};

	traverse(ast, {
		FunctionDeclaration(path) {
			tryProtectCandidate(path);
		},
		VariableDeclarator(path) {
			tryProtectCandidate(path);
		},
		ObjectMethod(path) {
			tryProtectCandidate(path);
		},
		ObjectProperty(path) {
			tryProtectCandidate(path);
		},
	});

	const transformedSource = generate(ast, { comments: false }).code;
	const entry = createHybridEntry(transformedSource, protectedBundles);

	await mkdir(dirname(outputPath), { recursive: true });

	await build({
		stdin: {
			contents: entry,
			resolveDir: process.cwd(),
			sourcefile: "hybrid-entry.ts",
			loader: "ts",
		},
		bundle: true,
		minify: true,
		legalComments: "none",
		format: "iife",
		platform: "browser",
		outfile: outputPath,
	});

	let finalOutput = await readFile(outputPath, "utf-8");
	if (options.obfuscate) {
		const es5Output = downlevelToEs5(finalOutput);
		finalOutput = JavaScriptObfuscator.obfuscate(es5Output, obfuscatorOptions).getObfuscatedCode();
	}

	if (userscriptHeader) {
		finalOutput = `${userscriptHeader}\n${finalOutput}`;
	}

	await writeFile(outputPath, finalOutput, "utf-8");

	const report: HybridBuildReport = {
		inputPath,
		outputPath,
		protectedCount: protectedRecords.length,
		skippedCount: skippedRecords.length,
		protected: protectedRecords,
		skipped: skippedRecords,
	};

	const reportPath = `${outputPath}.report.json`;
	await writeFile(reportPath, JSON.stringify(report, null, 2), "utf-8");

	console.log(`Hybrid bundle written to: ${outputPath}`);
	console.log(`Hybrid report written to: ${reportPath}`);
	console.log(
		`Hybrid protection summary: protected=${report.protectedCount}, skipped=${report.skippedCount}`,
	);

	return report;
}

export { buildHybrid };
