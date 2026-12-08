import * as assert from "node:assert/strict";
import { buildFormData, type FieldState, formTitle, parseHtmlForm } from "../../../src/webview/form";
import { useDom } from "./webviewDom";

const empty: FieldState = { selected: [], custom: "", text: "" };

function build(html: string, fields: Array<Partial<FieldState>> = [], cards: Array<boolean | undefined> = []) {
	const form = parseHtmlForm(html);
	const result = buildFormData(form, { fields: form.fields.map((_, index) => ({ ...empty, ...fields[index] })), cards });
	return { form, data: { ...result.data }, errors: result.errors };
}

describe("html form", () => {
	useDom();

	it("answers a radio group with one string; free text replaces the option", () => {
		const html = `<form><fieldset><legend>Database</legend>
			<label><input type="radio" name="db" value="pg" checked> Postgres</label>
			<label><input type="radio" name="db" value="sqlite"> SQLite</label></fieldset></form>`;
		const { form, data } = build(html, [{ selected: ["sqlite"] }]);
		assert.equal(formTitle(form), "Database");
		assert.deepEqual(data, { db: "sqlite" });
		assert.deepEqual(build(html, [{ selected: ["sqlite"], custom: " DuckDB " }]).data, { db: "DuckDB" });
	});

	it("offers no free text when an option is already Other", () => {
		const html = `<form><label><input type="radio" name="a" value="1"> One</label><label><input type="radio" name="a" value="2"> Other</label></form>`;
		assert.equal((parseHtmlForm(html).fields[0] as { other: boolean }).other, false);
	});

	it("answers several checked options with a list, and free text is added to it", () => {
		const html = `<form><label><input type="checkbox" name="f" value="a"> A</label><label><input type="checkbox" name="f" value="b"> B</label>
			<label><input type="checkbox" name="f" value="c" disabled> C</label></form>`;
		assert.deepEqual(build(html, [{ selected: ["b", "a", "c"], custom: "x" }]).data, { f: ["a", "b", "x"] });
		assert.deepEqual(build(html, [{}]).data, { f: [] });
	});

	it("answers a single checkbox with its value when checked and with nothing otherwise", () => {
		const html = `<form><label><input type="checkbox" name="agree" value="yes"> I agree</label></form>`;
		assert.deepEqual(build(html, [{ selected: ["yes"] }]).data, { agree: "yes" });
		assert.deepEqual(build(html, [{}]).data, {});
	});

	it("starts a single select on its first enabled option and lists the values of a multiple select", () => {
		const html = `<form><select name="s"><option value="x" disabled>X</option><option value="y">Y</option></select>
			<select name="m" multiple><option>P</option><option>Q</option></select></form>`;
		const { form } = build(html);
		assert.deepEqual(
			form.fields.map(field => field.kind === "choice" && field.options.filter(option => option.checked).map(option => option.value)),
			[["y"], []],
		);
		assert.deepEqual(build(html, [{ selected: ["y"] }, { selected: ["Q", "P"] }]).data, { s: "y", m: ["P", "Q"] });
	});

	it("checks text entries and turns numbers into numbers", () => {
		const html = `<form><input name="n" type="number" min="1" max="10" required><input name="e" type="email"><textarea name="t" maxlength="3"></textarea>
			<input name="p" pattern="[a-z]+"><input type="hidden" name="h" value="kept"></form>`;
		const ok = build(html, [{ text: "5" }, { text: "a@b.c" }, { text: "abc" }, { text: "xyz" }]);
		assert.deepEqual(ok.data, { h: "kept", n: 5, e: "a@b.c", t: "abc", p: "xyz" });
		assert.equal(ok.errors.size, 0);
		const bad = build(html, [{ text: "" }, { text: "nope" }, { text: "abcd" }, { text: "XYZ" }]);
		assert.deepEqual(
			[...bad.errors],
			[
				[0, "Required"],
				[1, "Enter an email address"],
				[2, "At most 3 characters"],
				[3, "Must match [a-z]+"],
			],
		);
		assert.equal(build(html, [{ text: "11" }]).errors.get(0), "Must be at most 10");
	});

	it("accepts a full URL and rejects anything else in a url field", () => {
		const html = `<form><input name="u" type="url"></form>`;
		assert.equal(build(html, [{ text: "https://example.com/a?b=1" }]).errors.size, 0);
		assert.equal(build(html, [{ text: "example.com" }]).errors.get(0), "Enter a full URL");
	});

	it("requires a choice only when it is marked required", () => {
		const html = `<form><label><input type="radio" name="r" value="1" required> 1</label><label><input type="radio" name="r" value="2"> 2</label></form>`;
		assert.equal(build(html, [{}]).errors.get(0), "Required");
	});

	it("reads a deck of yes/no cards; a skipped card is left out", () => {
		const html = `<form><booldeck yes="Fix" no="Ignore"><card name="a"><p>Alpha</p></card><card name="b" no="Later"><p>Beta</p></card><card name="c"><p>Gamma</p></card></booldeck></form>`;
		const { form, data } = build(html, [], [true, false, undefined]);
		assert.deepEqual(
			form.cards.map(card => [card.name, card.yes, card.no]),
			[
				["a", "Fix", "Ignore"],
				["b", "Fix", "Later"],
				["c", "Fix", "Ignore"],
			],
		);
		assert.deepEqual(data, { a: true, b: false });
	});

	it("keeps scripts, frames and handlers out of what it reads", () => {
		const html = `<form><script>alert(1)</script><iframe src="https://x"></iframe><p onclick="evil()">Hello</p><img src="https://x/y.png" alt="logo"></form>`;
		const form = parseHtmlForm(html);
		assert.equal(form.fields.length, 0);
		assert.deepEqual(form.sections[0].blocks, [
			{ kind: "text", text: "Hello", heading: false },
			{ kind: "image", src: "https://x/y.png", alt: "logo" },
		]);
	});
});
