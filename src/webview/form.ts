import type { FormDataRecord, FormDataValue } from "../omp/api";

/**
 * Reads the HTML `<form>` of an OMP `form` dialog (the `ask` tool) into plain data and builds the answer
 * from what the user entered. It follows OMP's own form reader, so an answer built here is accepted by OMP.
 * The HTML is parsed into an inert document and never inserted into the page.
 */

export interface FormOption {
	value: string;
	label: string;
	checked: boolean;
	disabled: boolean;
}

export interface ChoiceField {
	kind: "choice";
	name: string;
	multi: boolean;
	/** From a `<select>`: its options are fixed, with no free text. */
	select: boolean;
	/** Offers an "Other" free-text answer next to the options. */
	other: boolean;
	options: FormOption[];
	required: boolean;
}

export interface TextField {
	kind: "text";
	name: string;
	type: string;
	multiline: boolean;
	label: string;
	value: string;
	placeholder: string;
	required: boolean;
	min?: number;
	max?: number;
	pattern?: string;
	minLength?: number;
	maxLength?: number;
	rows: number;
}

export type FormField = ChoiceField | TextField;

export type FormBlock =
	| { kind: "text"; text: string; heading: boolean }
	| { kind: "pre"; text: string }
	| { kind: "list"; items: string[]; ordered: boolean }
	| { kind: "table"; rows: string[][]; headerRows: number }
	| { kind: "image"; src: string; alt: string }
	| { kind: "field"; field: FormField };

export interface FormSection {
	title: string;
	blocks: FormBlock[];
}

export interface FormCard {
	name: string;
	blocks: FormBlock[];
	yes: string;
	no: string;
}

export interface ParsedForm {
	sections: FormSection[];
	/** Every named or unnamed control, in document order. */
	fields: FormField[];
	hidden: Array<[string, string]>;
	cards: FormCard[];
}

/** What the user entered into one field. */
export interface FieldState {
	/** Values of the checked options. */
	selected: string[];
	/** Free text of an "Other" answer. */
	custom: string;
	/** Text of a text field. */
	text: string;
}

export interface FormState {
	/** One entry per `ParsedForm.fields`, in order. */
	fields: readonly FieldState[];
	/** One entry per `ParsedForm.cards`: true accepts, false declines, undefined skips. */
	cards: ReadonlyArray<boolean | undefined>;
}

const IGNORED = new Set(["button", "head", "iframe", "link", "meta", "noscript", "script", "style", "template", "title"]);
const HEADINGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "summary"]);
const BLOCKS = new Set([
	"address",
	"article",
	"aside",
	"blockquote",
	"dd",
	"details",
	"div",
	"dl",
	"dt",
	"figure",
	"figcaption",
	"footer",
	"header",
	"li",
	"main",
	"nav",
	"p",
	"section",
]);
const NON_VALUE_INPUTS = new Set(["button", "file", "image", "reset", "submit"]);
const CONTROLS = "input, select, textarea";
const TEXT_NODE = 3;

function collapse(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function numberAttribute(el: Element, name: string): number | undefined {
	const raw = el.getAttribute(name);
	if (raw === null || raw.trim() === "") return undefined;
	const value = Number(raw);
	return Number.isFinite(value) ? value : undefined;
}

/** Visible text of `el`, without form controls and ignored elements. */
function textOf(el: Node): string {
	let out = "";
	for (const child of el.childNodes) {
		if (child.nodeType === TEXT_NODE) {
			out += child.nodeValue ?? "";
			continue;
		}
		const element = child as Element;
		const tag = element.localName;
		if (!tag || IGNORED.has(tag) || tag === "input" || tag === "select" || tag === "textarea" || tag === "svg") continue;
		if (tag === "br") out += " ";
		else if (tag === "img") out += element.getAttribute("alt") ?? "";
		else out += ` ${textOf(element)} `;
	}
	return collapse(out);
}

class FormReader {
	readonly #sections: FormSection[] = [];
	#current: FormSection = { title: "", blocks: [] };
	readonly #fields: FormField[] = [];
	readonly #hidden: Array<[string, string]> = [];
	readonly #cards: FormCard[] = [];
	readonly #groups = new Map<string, ChoiceField>();
	readonly #labels = new Map<string, Element>();
	#buffer = "";
	#inDeck = false;
	#fieldsetDepth = 0;

	constructor(private readonly root: Element) {
		this.#sections.push(this.#current);
	}

	read(): ParsedForm {
		const ids = new Set<string>();
		for (const control of this.root.querySelectorAll(CONTROLS)) if (control.id) ids.add(control.id);
		for (const label of this.root.querySelectorAll("label")) {
			const target = label.getAttribute("for");
			if (target && ids.has(target) && !this.#labels.has(target)) this.#labels.set(target, label);
		}
		this.#walkChildren(this.root);
		this.#flush(false);
		for (const field of this.#fields) {
			if (field.kind === "choice" && !field.select && field.options.length >= 2) {
				field.other = !field.options.some(option => /^\s*other\b/i.test(option.label));
			}
		}
		return {
			sections: this.#sections.filter(section => section.blocks.length > 0 || section.title),
			fields: this.#fields,
			hidden: this.#hidden,
			cards: this.#cards,
		};
	}

	#flush(heading: boolean): void {
		const text = collapse(this.#buffer.replace(/[^\S\n]+/g, " "));
		this.#buffer = "";
		if (text) this.#current.blocks.push({ kind: "text", text, heading });
	}

	#walkChildren(node: Node): void {
		for (const child of [...node.childNodes]) this.#walk(child);
	}

	#walk(node: Node): void {
		if (node.nodeType === TEXT_NODE) {
			this.#buffer += node.nodeValue ?? "";
			return;
		}
		const el = node as Element;
		const tag = el.localName;
		if (!tag || IGNORED.has(tag)) return;
		switch (tag) {
			case "br":
				this.#buffer += " ";
				return;
			case "hr":
				this.#flush(false);
				return;
			case "input":
			case "select":
			case "textarea":
				this.#control(el, undefined);
				return;
			case "label":
				this.#label(el);
				return;
			case "fieldset":
				this.#fieldset(el);
				return;
			case "booldeck":
				if (!this.#inDeck) this.#deck(el);
				return;
			case "ul":
			case "ol":
				this.#list(el, tag === "ol");
				return;
			case "pre":
				this.#flush(false);
				this.#current.blocks.push({ kind: "pre", text: (el.textContent ?? "").replace(/^\n/, "").trimEnd() });
				return;
			case "table":
				this.#table(el);
				return;
			case "img": {
				const src = el.getAttribute("src")?.trim() ?? "";
				this.#flush(false);
				if (src) this.#current.blocks.push({ kind: "image", src, alt: collapse(el.getAttribute("alt") ?? "") });
				return;
			}
			case "svg": {
				const label = collapse(el.getAttribute("aria-label") ?? el.querySelector("title")?.textContent ?? "");
				this.#flush(false);
				if (label) this.#current.blocks.push({ kind: "text", text: label, heading: false });
				return;
			}
			case "legend":
				this.#flush(false);
				this.#walkChildren(el);
				this.#flush(true);
				return;
		}
		if (HEADINGS.has(tag)) {
			this.#flush(false);
			this.#walkChildren(el);
			this.#flush(true);
		} else if (BLOCKS.has(tag)) {
			this.#flush(false);
			this.#walkChildren(el);
			this.#flush(false);
		} else {
			this.#walkChildren(el);
		}
	}

	#fieldset(el: Element): void {
		this.#flush(false);
		const legend = [...el.children].find(child => child.localName === "legend");
		const title = legend ? textOf(legend) : "";
		if (this.#fieldsetDepth === 0) this.#startSection(title);
		else if (title) this.#current.blocks.push({ kind: "text", text: title, heading: true });
		this.#fieldsetDepth++;
		for (const child of [...el.childNodes]) if (child !== legend) this.#walk(child);
		this.#flush(false);
		this.#fieldsetDepth--;
		if (this.#fieldsetDepth === 0) this.#startSection("");
	}

	#startSection(title: string): void {
		if (this.#current.blocks.length === 0 && !this.#current.title) {
			this.#current.title = title;
			return;
		}
		this.#current = { title, blocks: [] };
		this.#sections.push(this.#current);
	}

	#label(el: Element): void {
		const controls = [...el.querySelectorAll(CONTROLS)];
		if (controls.length === 0) {
			const target = el.getAttribute("for");
			if (target && this.#labels.get(target) === el) return;
			this.#walkChildren(el);
			return;
		}
		this.#flush(false);
		const text = textOf(el);
		for (const control of controls) this.#control(control, text);
	}

	#list(el: Element, ordered: boolean): void {
		this.#flush(false);
		if (el.querySelector(CONTROLS)) {
			this.#walkChildren(el);
			this.#flush(false);
			return;
		}
		const items = [...el.children]
			.filter(child => child.localName === "li")
			.map(textOf)
			.filter(Boolean);
		if (items.length > 0) this.#current.blocks.push({ kind: "list", items, ordered });
	}

	#table(el: Element): void {
		this.#flush(false);
		if (el.querySelector(CONTROLS)) {
			this.#walkChildren(el);
			this.#flush(false);
			return;
		}
		const rows = [...el.querySelectorAll("tr")].map(row => [...row.children].filter(cell => cell.localName === "td" || cell.localName === "th").map(textOf));
		let headerRows = 0;
		const trs = [...el.querySelectorAll("tr")];
		while (headerRows < trs.length && [...trs[headerRows].children].every(cell => cell.localName === "th")) headerRows++;
		if (rows.some(row => row.some(Boolean))) this.#current.blocks.push({ kind: "table", rows, headerRows });
	}

	#deck(el: Element): void {
		this.#flush(false);
		const yes = collapse(el.getAttribute("yes") ?? "") || "Yes";
		const no = collapse(el.getAttribute("no") ?? "") || "No";
		const outer = this.#current;
		this.#inDeck = true;
		for (const card of el.querySelectorAll("card")) {
			this.#current = { title: "", blocks: [] };
			this.#walkChildren(card);
			this.#flush(false);
			this.#cards.push({
				name: card.getAttribute("name") ?? "",
				blocks: this.#current.blocks,
				yes: collapse(card.getAttribute("yes") ?? "") || yes,
				no: collapse(card.getAttribute("no") ?? "") || no,
			});
		}
		this.#inDeck = false;
		this.#current = outer;
	}

	#labelOf(el: Element, given: string | undefined): string {
		if (given) return given;
		const label = el.id ? this.#labels.get(el.id) : undefined;
		if (label) return textOf(label);
		return collapse(el.getAttribute("aria-label") ?? el.getAttribute("title") ?? "");
	}

	#add(field: FormField): FormBlock {
		const block: FormBlock = { kind: "field", field };
		this.#fields.push(field);
		this.#current.blocks.push(block);
		return block;
	}

	#control(el: Element, given: string | undefined): void {
		this.#flush(false);
		if (this.#inDeck) return;
		const name = el.getAttribute("name") ?? "";
		const required = el.hasAttribute("required");
		const tag = el.localName;
		if (tag === "select") {
			const multi = el.hasAttribute("multiple");
			const options = [...el.querySelectorAll("option")].map(option => {
				const label = collapse(option.textContent ?? "");
				return { value: option.getAttribute("value") ?? label, label, checked: option.hasAttribute("selected"), disabled: option.hasAttribute("disabled") };
			});
			if (!multi && !options.some(option => option.checked)) {
				const first = options.find(option => !option.disabled);
				if (first) first.checked = true;
			}
			this.#add({ kind: "choice", name, multi, select: true, other: false, options, required });
			return;
		}
		if (tag === "textarea") {
			this.#add({
				kind: "text",
				name,
				type: "textarea",
				multiline: true,
				label: this.#labelOf(el, given),
				value: (el.textContent ?? "").replace(/^\r?\n/, ""),
				placeholder: collapse(el.getAttribute("placeholder") ?? ""),
				required,
				minLength: numberAttribute(el, "minlength"),
				maxLength: numberAttribute(el, "maxlength"),
				rows: numberAttribute(el, "rows") ?? 4,
			});
			return;
		}
		const type = (el.getAttribute("type") ?? "text").toLowerCase();
		const value = el.getAttribute("value");
		if (type === "hidden") {
			if (name) this.#hidden.push([name, value ?? ""]);
			return;
		}
		if (NON_VALUE_INPUTS.has(type)) return;
		if (type === "radio" || type === "checkbox") {
			const label = this.#labelOf(el, given);
			const option: FormOption = {
				value: value ?? "on",
				label: label || (value ?? name),
				checked: el.hasAttribute("checked"),
				disabled: el.hasAttribute("disabled"),
			};
			const key = `${type}\0${name}`;
			const group = this.#groups.get(key);
			if (group) {
				group.options.push(option);
				group.required ||= required;
				return;
			}
			const field: ChoiceField = { kind: "choice", name, multi: type === "checkbox", select: false, other: false, options: [option], required };
			this.#groups.set(key, field);
			this.#add(field);
			return;
		}
		this.#add({
			kind: "text",
			name,
			type,
			multiline: false,
			label: this.#labelOf(el, given),
			value: value ?? "",
			placeholder: collapse(el.getAttribute("placeholder") ?? ""),
			required,
			min: numberAttribute(el, "min"),
			max: numberAttribute(el, "max"),
			pattern: el.getAttribute("pattern") ?? undefined,
			minLength: numberAttribute(el, "minlength"),
			maxLength: numberAttribute(el, "maxlength"),
			rows: 1,
		});
	}
}

/** The first `<form>` of `html` (or the whole document) as sections, fields, hidden values and yes/no cards. */
export function parseHtmlForm(html: string): ParsedForm {
	const doc = new DOMParser().parseFromString(html, "text/html");
	return new FormReader(doc.querySelector("form") ?? doc.body).read();
}

/** What each section of the form asks: its legend, else its first heading; sections with neither are left out. */
export function formQuestions(form: ParsedForm): string[] {
	return form.sections.flatMap(section => {
		if (section.title) return [section.title];
		const heading = section.blocks.find(block => block.kind === "text" && block.heading);
		return heading?.kind === "text" ? [heading.text] : [];
	});
}

/** What the form is about, for the card's title: its first legend or heading. */
export function formTitle(form: ParsedForm): string {
	return formQuestions(form)[0] ?? "Question";
}

/** Whether the field answers with a list: several options that can be checked together. */
export function answersWithList(field: ChoiceField): boolean {
	return field.multi && field.options.length > 1;
}

/** The value a text field submits: a number for a numeric field with a numeric entry. */
function textValue(field: TextField, raw: string): string | number {
	if ((field.type === "number" || field.type === "range") && raw.trim() !== "") {
		const value = Number(raw);
		if (Number.isFinite(value)) return value;
	}
	return raw;
}

function fullPattern(pattern: string): RegExp | undefined {
	try {
		return new RegExp(`^(?:${pattern})$`, "v");
	} catch {
		try {
			return new RegExp(`^(?:${pattern})$`, "u");
		} catch {
			return undefined;
		}
	}
}

/** The problem with what was entered into a text field, if any. */
function textError(field: TextField, raw: string): string | undefined {
	if (raw.trim() === "") return field.required ? "Required" : undefined;
	if (field.type === "number" || field.type === "range") {
		const value = Number(raw);
		if (!Number.isFinite(value)) return "Enter a number";
		if (field.min !== undefined && value < field.min) return `Must be at least ${field.min}`;
		if (field.max !== undefined && value > field.max) return `Must be at most ${field.max}`;
	}
	if (field.minLength !== undefined && raw.length < field.minLength) return `Needs at least ${field.minLength} characters`;
	if (field.maxLength !== undefined && raw.length > field.maxLength) return `At most ${field.maxLength} characters`;
	if (field.type === "email" && !/^[^\s@]+@[^\s@]+$/.test(raw)) return "Enter an email address";
	if (field.type === "url") {
		try {
			new URL(raw);
		} catch {
			return "Enter a full URL";
		}
	}
	if (field.pattern && fullPattern(field.pattern)?.test(raw) === false) {
		return `Must match ${field.pattern.length > 40 ? `${field.pattern.slice(0, 39)}…` : field.pattern}`;
	}
	return undefined;
}

/**
 * The form data to answer with, and the problems to show instead when some entries are not acceptable
 * (by field index). Several checked options give a list, one option a single string; a single checkbox
 * gives its value when checked and nothing otherwise; a skipped card gives nothing.
 */
export function buildFormData(form: ParsedForm, state: FormState): { data: FormDataRecord; errors: Map<number, string> } {
	const data: FormDataRecord = Object.create(null) as FormDataRecord;
	for (const [name, value] of form.hidden) data[name] = value;
	const errors = new Map<number, string>();
	form.fields.forEach((field, index) => {
		const entered = state.fields[index] ?? { selected: [], custom: "", text: "" };
		let value: FormDataValue | undefined;
		if (field.kind === "choice") {
			const chosen = new Set(entered.selected);
			const values = field.options.filter(option => chosen.has(option.value) && !option.disabled).map(option => option.value);
			const custom = field.other ? entered.custom.trim() : "";
			if (answersWithList(field)) value = custom ? [...values, custom] : values;
			else value = custom || values[0];
			const empty = value === undefined || (Array.isArray(value) && value.length === 0);
			if (field.required && empty) errors.set(index, answersWithList(field) ? "Select at least one" : "Required");
		} else {
			const error = textError(field, entered.text);
			if (error) errors.set(index, error);
			value = textValue(field, entered.text);
		}
		if (field.name && value !== undefined) data[field.name] = value;
	});
	form.cards.forEach((card, index) => {
		const answer = state.cards[index];
		if (card.name && answer !== undefined) data[card.name] = answer;
	});
	return { data, errors };
}
