import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { toolArgPaths, toolResultFiles } from "../../../src/shared/toolFiles";
import { isWithinRealRoots, isWithinRoots, lineDelta, resolveToolPath } from "../../../src/vscode/changePaths";

const cwd = path.resolve("/work/repo");

describe("resolveToolPath", () => {
	it("resolves relative paths against cwd and keeps absolute ones", () => {
		assert.equal(resolveToolPath("src/a.ts", cwd), path.join(cwd, "src/a.ts"));
		assert.equal(resolveToolPath(path.resolve("/abs/b.ts"), cwd), path.resolve("/abs/b.ts"));
	});

	it("expands a leading ~ with either separator to the home directory", () => {
		assert.equal(resolveToolPath("~", cwd), os.homedir());
		assert.equal(resolveToolPath("~/notes.md", cwd), path.join(os.homedir(), "notes.md"));
		assert.equal(resolveToolPath("~\\notes.md", cwd), path.join(os.homedir(), "\\notes.md"));
	});

	it("ignores URLs and internal schemes", () => {
		assert.equal(resolveToolPath("xd://ast_grep", cwd), undefined);
		assert.equal(resolveToolPath("https://example.com/a", cwd), undefined);
		assert.equal(resolveToolPath("skill://rules", cwd), undefined);
		assert.equal(resolveToolPath("", cwd), undefined);
	});
});

describe("isWithinRoots", () => {
	it("accepts a root and paths below it, case-insensitively on Windows", () => {
		assert.equal(isWithinRoots("D:\\work\\repo", ["D:\\work\\repo"], path.win32), true);
		assert.equal(isWithinRoots("d:\\Work\\Repo\\src\\a.ts", ["D:\\work\\repo"], path.win32), true);
		assert.equal(isWithinRoots("/work/repo/..data/a", ["/work/repo"], path.posix), true);
		assert.equal(isWithinRoots("/other/b.ts", ["/work/repo", "/other"], path.posix), true);
	});

	it("rejects paths outside every root", () => {
		assert.equal(isWithinRoots("D:\\work\\repo2\\a.ts", ["D:\\work\\repo"], path.win32), false);
		assert.equal(isWithinRoots("D:\\work\\a.ts", ["D:\\work\\repo"], path.win32), false);
		assert.equal(isWithinRoots("E:\\work\\repo\\a.ts", ["D:\\work\\repo"], path.win32), false);
		assert.equal(isWithinRoots("/etc/passwd", ["/work/repo"], path.posix), false);
		assert.equal(isWithinRoots("/work/a", [], path.posix), false);
	});

	it("rejects UNC paths outside the roots and Windows device paths", () => {
		assert.equal(isWithinRoots("\\\\attacker\\share\\x", ["D:\\work\\repo"], path.win32), false);
		assert.equal(isWithinRoots("\\\\?\\D:\\work\\repo\\a.ts", ["D:\\work\\repo"], path.win32), false);
		assert.equal(isWithinRoots("\\\\.\\D:\\work\\repo\\a.ts", ["D:\\work\\repo"], path.win32), false);
		assert.equal(isWithinRoots("\\\\server\\share\\repo\\a.ts", ["\\\\server\\share\\repo"], path.win32), true);
	});
});

describe("isWithinRealRoots", () => {
	let base: string;
	let workspace: string;
	let outside: string;

	beforeEach(() => {
		base = fs.mkdtempSync(path.join(os.tmpdir(), "omp-real-roots-"));
		workspace = path.join(base, "repo");
		outside = path.join(base, "outside");
		fs.mkdirSync(path.join(workspace, "sub"), { recursive: true });
		fs.mkdirSync(outside, { recursive: true });
	});

	afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

	it("rejects paths escaping through a symlink or junction and allows real or non-existent paths inside", () => {
		const escapeLink = path.join(workspace, "escape");
		fs.symlinkSync(outside, escapeLink, process.platform === "win32" ? "junction" : "dir");
		const internalTarget = path.join(workspace, "sub");
		const internalLink = path.join(workspace, "alias");
		fs.symlinkSync(internalTarget, internalLink, process.platform === "win32" ? "junction" : "dir");

		assert.equal(isWithinRealRoots(path.join(escapeLink, "secret.txt"), [workspace]), false);
		assert.equal(isWithinRealRoots(path.join(internalLink, "ok.txt"), [workspace]), true);
		assert.equal(isWithinRealRoots(path.join(workspace, "sub", "new", "file.ts"), [workspace]), true);
	});
});

describe("toolArgPaths", () => {
	it("collects path, file, paths[], oldPath/newPath and edits[].path", () => {
		assert.deepEqual(toolArgPaths({ path: "a.ts" }), ["a.ts"]);
		assert.deepEqual(toolArgPaths({ file: "b.ts" }), ["b.ts"]);
		assert.deepEqual(toolArgPaths({ paths: ["c.ts", 3, "d.ts"] }), ["c.ts", "d.ts"]);
		assert.deepEqual(toolArgPaths({ oldPath: "o.ts", newPath: "n.ts" }), ["o.ts", "n.ts"]);
		assert.deepEqual(toolArgPaths({ edits: [{ path: "e.ts" }, { path: "e.ts" }, {}] }), ["e.ts"]);
	});

	it("parses apply_patch style headers from an input string", () => {
		const input =
			"*** Begin Patch\n*** Add File: hello.txt\n+Hello\n*** Update File: src/app.py\n*** Move to: src/main.py\n@@\n*** Delete File: old.txt\n*** End Patch\n";
		assert.deepEqual(toolArgPaths({ input }), ["hello.txt", "src/app.py", "src/main.py", "old.txt"]);
	});

	it("parses apply_patch headers from an input with CRLF line endings", () => {
		const input = "*** Begin Patch\r\n*** Add File: hello.txt\r\n+Hello\r\n*** Update File: src/app.py\r\n*** Move to: src/main.py\r\n*** End Patch\r\n";
		assert.deepEqual(toolArgPaths({ input }), ["hello.txt", "src/app.py", "src/main.py"]);
	});

	it("returns nothing for non-objects", () => {
		assert.deepEqual(toolArgPaths(undefined), []);
		assert.deepEqual(toolArgPaths("a.ts"), []);
		assert.deepEqual(toolArgPaths({ path: 5 }), []);
	});
});

describe("toolResultFiles", () => {
	it("reads details.path, resolvedPath and oldText", () => {
		assert.deepEqual(toolResultFiles({ path: "/x/a.ts", oldText: "old" }), [{ path: "/x/a.ts", oldText: "old" }]);
		assert.deepEqual(toolResultFiles({ resolvedPath: "/x/w.ts" }), [{ path: "/x/w.ts" }]);
	});

	it("reads perFileResults entries including move sources", () => {
		assert.deepEqual(
			toolResultFiles({
				perFileResults: [
					{ path: "/x/a.ts", oldText: "a0" },
					{ path: "/x/new.ts", sourcePath: "/x/old.ts" },
				],
			}),
			[{ path: "/x/a.ts", oldText: "a0" }, { path: "/x/new.ts" }, { path: "/x/old.ts" }],
		);
	});

	it("dedupes and tolerates junk", () => {
		assert.deepEqual(toolResultFiles({ path: "/x/a.ts", resolvedPath: "/x/a.ts" }), [{ path: "/x/a.ts" }]);
		assert.deepEqual(toolResultFiles(undefined), []);
		assert.deepEqual(toolResultFiles("str"), []);
		assert.deepEqual(toolResultFiles({ perFileResults: "nope" }), []);
	});
});

describe("lineDelta", () => {
	it("counts added and removed lines", () => {
		assert.deepEqual(lineDelta("a\nb\nc\n", "a\nB\nc\nd\n"), { added: 2, removed: 1 });
		assert.deepEqual(lineDelta(null, "x\ny"), { added: 2, removed: 0 });
		assert.deepEqual(lineDelta("x\ny\n", null), { added: 0, removed: 2 });
		assert.deepEqual(lineDelta("same\n", "same\n"), { added: 0, removed: 0 });
	});
});
