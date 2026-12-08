import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openToolFile, workspaceRoots } from "../../src/vscode/workspaceFiles";
import { FileSystemError, FileType, type Range, stub, Uri, workspace } from "./stubs/vscode";

describe("workspace files", () => {
	const cwd = path.resolve("/work/repo");
	const folder = path.resolve("/work/docs");

	beforeEach(() => {
		stub.reset();
		workspace.workspaceFolders = [{ uri: Uri.file(folder) }];
	});

	it("treats the working directory and every workspace folder as roots", () => {
		assert.deepEqual(workspaceRoots(cwd), [cwd, Uri.file(folder).fsPath]);
	});

	it("ignores non-file workspace folders when building roots", async () => {
		workspace.workspaceFolders = [{ uri: Uri.from({ scheme: "vscode-vfs", authority: "github", path: "/" }) }, { uri: Uri.file(folder) }];
		assert.deepEqual(workspaceRoots(cwd), [cwd, Uri.file(folder).fsPath]);
		await openToolFile(path.resolve("/etc/passwd"), undefined, cwd);
		assert.equal(stub.callsTo("window.showWarningMessage").length, 1);
		assert.deepEqual(stub.callsTo("window.showTextDocument"), []);
	});

	it("asks before opening a path that escapes the workspace through a symlink or junction", async () => {
		const base = fs.mkdtempSync(path.join(os.tmpdir(), "omp-ws-link-"));
		const ws = path.join(base, "ws");
		const ext = path.join(base, "ext");
		fs.mkdirSync(ws);
		fs.mkdirSync(ext);
		fs.writeFileSync(path.join(ext, "secret.txt"), "top secret");
		fs.symlinkSync(ext, path.join(ws, "link"), process.platform === "win32" ? "junction" : "dir");
		try {
			await openToolFile("link/secret.txt", undefined, ws);
			assert.equal(stub.callsTo("window.showWarningMessage").length, 1);
			assert.deepEqual(stub.callsTo("window.showTextDocument"), []);
		} finally {
			fs.rmSync(base, { recursive: true, force: true });
		}
	});

	it("opens a file inside the workspace at the given line without asking", async () => {
		await openToolFile("src/a.ts", 12, cwd);
		assert.deepEqual(stub.callsTo("window.showWarningMessage"), []);
		const [[uri, options]] = stub.callsTo("window.showTextDocument") as [[Uri, { preview: boolean; selection: Range }]];
		assert.equal(uri.fsPath, Uri.file(path.join(cwd, "src", "a.ts")).fsPath);
		assert.equal(options.preview, true);
		assert.equal(options.selection.start.line, 11);
	});

	it("opens a file in another workspace folder without asking", async () => {
		await openToolFile(path.join(folder, "guide.md"), undefined, cwd);
		assert.deepEqual(stub.callsTo("window.showWarningMessage"), []);
		assert.equal(stub.callsTo("window.showTextDocument").length, 1);
	});

	it("asks before touching a file outside the workspace and respects a refusal", async () => {
		const outside = path.resolve("/etc/hosts");
		await openToolFile(outside, undefined, cwd);
		const [[message, options, ...actions]] = stub.callsTo("window.showWarningMessage") as [[string, { modal: boolean }, ...string[]]];
		assert.match(message, /outside the workspace/);
		assert.ok(message.includes(outside));
		assert.equal(options.modal, true);
		assert.deepEqual(actions, ["Open"]);
		assert.deepEqual(stub.callsTo("window.showTextDocument"), []);
		assert.deepEqual(stub.callsTo("workspace.fs.stat"), []);
	});

	it("opens a file outside the workspace once confirmed", async () => {
		stub.on("window.showWarningMessage", () => "Open");
		await openToolFile("\\\\server\\share\\x.txt", undefined, cwd);
		assert.equal(stub.callsTo("window.showTextDocument").length, 1);
	});

	it("rejects URLs", async () => {
		await assert.rejects(openToolFile("https://example.com/a", undefined, cwd), /Not a local file: https:\/\/example\.com\/a/);
		assert.deepEqual(stub.callsTo("window.showTextDocument"), []);
	});

	describe("a file that does not exist", () => {
		const shown = () => (stub.callsTo("window.showTextDocument") as [[Uri]]).map(([uri]) => uri.fsPath);

		beforeEach(() => {
			stub.on("workspace.fs.stat", (uri: Uri) => Promise.reject(FileSystemError.FileNotFound(uri)));
			stub.on("workspace.asRelativePath", (uri: Uri) => path.relative(folder, uri.fsPath).replace(/\\/g, "/"));
		});

		it("opens the only workspace file with that name", async () => {
			const found = Uri.file(path.join(folder, "src", "extension.ts"));
			stub.on("workspace.findFiles", () => [found]);
			await openToolFile("extension.ts", 3, cwd);
			assert.deepEqual(stub.callsTo("workspace.findFiles"), [["**/extension.ts", "**/{node_modules,.git}/**", 20]]);
			assert.deepEqual(shown(), [found.fsPath]);
			const [[, options]] = stub.callsTo("window.showTextDocument") as [[Uri, { selection: Range }]];
			assert.equal(options.selection.start.line, 2);
		});

		it("lets the user pick among several workspace files with that name", async () => {
			const first = Uri.file(path.join(folder, "a", "index.ts"));
			const second = Uri.file(path.join(folder, "b", "index.ts"));
			stub.on("workspace.findFiles", () => [first, second]);
			stub.on("window.showQuickPick", (items: Array<{ label: string }>) => items[1]);
			await openToolFile("index.ts", undefined, cwd);
			const [[items, options]] = stub.callsTo("window.showQuickPick") as [[Array<{ label: string }>, { placeHolder: string }]];
			assert.deepEqual(
				items.map(item => item.label),
				["a/index.ts", "b/index.ts"],
			);
			assert.match(options.placeHolder, /index\.ts/);
			assert.deepEqual(shown(), [second.fsPath]);
		});

		it("opens nothing when the user dismisses the pick", async () => {
			stub.on("workspace.findFiles", () => [Uri.file(path.join(folder, "a", "index.ts")), Uri.file(path.join(folder, "b", "index.ts"))]);
			await openToolFile("index.ts", undefined, cwd);
			assert.deepEqual(shown(), []);
		});

		it("reports a name found nowhere in the workspace", async () => {
			stub.on("workspace.findFiles", () => []);
			await assert.rejects(openToolFile("nowhere.ts:4", undefined, cwd), /^Error: File not found: nowhere\.ts:4$/);
			assert.deepEqual(shown(), []);
		});

		it("reports a missing path with a directory part without searching", async () => {
			await assert.rejects(openToolFile("src/gone.ts", undefined, cwd), /^Error: File not found: src\/gone\.ts$/);
			assert.deepEqual(stub.callsTo("workspace.findFiles"), []);
			assert.deepEqual(shown(), []);
		});

		it("does not search for a name that is a glob pattern", async () => {
			await assert.rejects(openToolFile("*.ts", undefined, cwd), /^Error: File not found: \*\.ts$/);
			assert.deepEqual(stub.callsTo("workspace.findFiles"), []);
		});
	});

	it("surfaces a failure to check whether the file exists", async () => {
		stub.on("workspace.fs.stat", () => Promise.reject(new Error("disk on fire")));
		await assert.rejects(openToolFile("a.ts", undefined, cwd), /disk on fire/);
		assert.deepEqual(stub.callsTo("window.showTextDocument"), []);
	});

	it("treats a directory stat as non-existent instead of trying to open it as a file", async () => {
		stub.on("workspace.fs.stat", () => ({ type: FileType.Directory, size: 0 }));
		await assert.rejects(openToolFile("src/dir", undefined, cwd), /File not found/);
		assert.deepEqual(stub.callsTo("window.showTextDocument"), []);
	});
});
