import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";
import { buildHybrid } from "../src/builder/hybrid.js";

describe("Hybrid Builder", () => {
	it("函数级保护 + fallback 产物可执行", async () => {
		const workdir = await mkdtemp(join(tmpdir(), "twisted-hybrid-"));
		try {
			const inputPath = join(workdir, "input.js");
			const outputPath = join(workdir, "output.js");
			const source = `
				function add(a, b) {
					return a + b;
				}

				const mul = (a, b) => a * b;

				const state = {
					value: 2,
					get() {
						return this.value + 1;
					},
				};

				const fallback = function complex(value = 1) {
					return value;
				};

				window.__HYBRID_RESULT__ = {
					add: add(1, 2),
					mul: mul(3, 4),
					method: state.get(),
					fallback: fallback(),
				};
			`;

			await writeFile(inputPath, source, "utf-8");
			const report = await buildHybrid(inputPath, outputPath);
			assert.ok(report.protectedCount >= 3);
			assert.ok(report.skipped.some((item) => item.label.includes("fallback")));

			const dom = new JSDOM(`<!doctype html><html><body></body></html>`, {
				runScripts: "outside-only",
				url: "https://example.com/",
			});
			const output = await readFile(outputPath, "utf-8");
			dom.window.eval(output);

			assert.deepStrictEqual(JSON.parse(JSON.stringify((dom.window as any).__HYBRID_RESULT__)), {
				add: 3,
				mul: 12,
				method: 3,
				fallback: 1,
			});
		} finally {
			await rm(workdir, { recursive: true, force: true });
		}
	});
});
