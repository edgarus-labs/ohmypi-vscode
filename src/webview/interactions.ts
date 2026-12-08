import type { InteractionRequest, InteractionResponse } from "../omp/api";
import { type AskQuestionState, buildAskAnswers } from "./ask";
import { h } from "./dom";
import {
	answersWithList,
	buildFormData,
	type ChoiceField,
	type FieldState,
	type FormBlock,
	type FormCard,
	type FormField,
	formTitle,
	type ParsedForm,
	parseHtmlForm,
	type TextField,
} from "./form";
import type { PendingInteraction, WebviewMessage } from "./protocol";

type Respond = (id: string, response: InteractionResponse) => void;

function actions(...buttons: HTMLElement[]): HTMLElement {
	return h("div", { class: "interaction-actions" }, ...buttons);
}

function cancelButton(id: string, respond: Respond): HTMLElement {
	return h("button", { class: "secondary", onClick: () => respond(id, { kind: "cancelled" }) }, "Cancel");
}

function renderAsk(request: Extract<InteractionRequest, { kind: "ask" }>, respond: Respond): HTMLElement[] {
	const readers: Array<() => AskQuestionState> = [];
	const fields = request.questions.map((question, qIndex) => {
		const name = `ask-${request.id}-${qIndex}`;
		const type = question.multi ? "checkbox" : "radio";
		const optionInputs = question.options.map(option => ({ option, control: h("input", { attrs: { type, name, value: option.label } }) }));
		const other = h("input", { class: "text", attrs: { type: "text", placeholder: "Other…", "aria-label": `${question.question} — other` } });
		if (!question.multi) {
			other.addEventListener("input", () => {
				if (other.value.trim()) for (const { control } of optionInputs) control.checked = false;
			});
			for (const { control } of optionInputs) control.addEventListener("change", () => (other.value = ""));
		}
		other.addEventListener("keydown", event => {
			if (event.key === "Enter" && !event.isComposing) {
				event.preventDefault();
				submit();
			}
		});
		readers.push(() => ({ selected: optionInputs.filter(({ control }) => control.checked).map(({ option }) => option.label), custom: other.value }));
		return h(
			"fieldset",
			{ class: "ask-question" },
			h("legend", undefined, question.header ? `${question.header}: ${question.question}` : question.question),
			...optionInputs.map(({ option, control }, oIndex) =>
				h(
					"label",
					{ class: "ask-option", title: option.preview },
					control,
					h(
						"span",
						{ class: "ask-option-text" },
						h("span", { class: "ask-option-label" }, option.label),
						question.recommended === oIndex ? h("span", { class: "ask-recommended" }, "recommended") : null,
						option.description ? h("span", { class: "meta ask-option-description" }, option.description) : null,
					),
				),
			),
			other,
		);
	});
	const submit = () =>
		respond(request.id, {
			kind: "answers",
			answers: buildAskAnswers(
				request.questions,
				readers.map(read => read()),
			),
		});
	return [...fields, actions(h("button", { class: "primary", onClick: submit }, "Submit"), cancelButton(request.id, respond))];
}

function renderFormBlock(block: FormBlock, renderField: (field: FormField) => HTMLElement): HTMLElement | null {
	switch (block.kind) {
		case "text":
			return h("div", { class: block.heading ? "form-heading" : "form-prose" }, block.text);
		case "pre":
			return h("pre", { class: "form-pre" }, block.text);
		case "list":
			return h(block.ordered ? "ol" : "ul", { class: "form-list" }, ...block.items.map(item => h("li", undefined, item)));
		case "table":
			return h(
				"table",
				{ class: "form-table" },
				...block.rows.map((row, index) => h("tr", undefined, ...row.map(cell => h(index < block.headerRows ? "th" : "td", undefined, cell)))),
			);
		case "image":
			// Only inline images are shown: the page's content policy allows no other source.
			return block.src.startsWith("data:image/")
				? h("img", { class: "form-image", attrs: { src: block.src, alt: block.alt } })
				: block.alt
					? h("div", { class: "form-prose" }, block.alt)
					: null;
		case "field":
			return renderField(block.field);
	}
}

function renderForm(request: Extract<InteractionRequest, { kind: "form" }>, form: ParsedForm, respond: Respond): HTMLElement[] {
	const prefix = `form-${request.id}`;
	const readers: Array<() => FieldState> = [];
	const errorSlots: HTMLElement[] = [];
	const firstControls: HTMLElement[] = [];
	const cardReaders: Array<() => boolean | undefined> = [];
	const submit = () => {
		const { data, errors } = buildFormData(form, { fields: readers.map(read => read()), cards: cardReaders.map(read => read()) });
		errorSlots.forEach((slot, index) => {
			const message = errors.get(index);
			slot.textContent = message ?? "";
			slot.hidden = message === undefined;
		});
		if (errors.size > 0) {
			firstControls[Math.min(...errors.keys())]?.focus();
			return;
		}
		respond(request.id, { kind: "data", data: { ...data } });
	};
	const onEnter = (control: HTMLInputElement) =>
		control.addEventListener("keydown", event => {
			if (event.key === "Enter" && !event.isComposing) {
				event.preventDefault();
				submit();
			}
		});
	const renderChoice = (field: ChoiceField, index: number): HTMLElement => {
		const name = `${prefix}-${index}`;
		const type = field.multi ? "checkbox" : "radio";
		const inputs = field.options.map(option => {
			const control = h("input", { attrs: { type, name, value: option.value } });
			control.checked = option.checked;
			control.disabled = option.disabled;
			return { option, control };
		});
		const other = field.other ? h("input", { class: "text", attrs: { type: "text", placeholder: "Other…", "aria-label": "Other" } }) : undefined;
		if (other) {
			onEnter(other);
			if (!answersWithList(field)) {
				other.addEventListener("input", () => {
					if (other.value.trim()) for (const { control } of inputs) control.checked = false;
				});
				for (const { control } of inputs) control.addEventListener("change", () => (other.value = ""));
			}
		}
		readers[index] = () => ({
			selected: inputs.filter(({ control }) => control.checked).map(({ option }) => option.value),
			custom: other?.value ?? "",
			text: "",
		});
		firstControls[index] = (inputs.find(({ control }) => !control.disabled)?.control ?? other) as HTMLElement;
		return h(
			"div",
			{ class: "form-field" },
			...inputs.map(({ option, control }) =>
				h("label", { class: "ask-option" }, control, h("span", { class: "ask-option-text" }, h("span", { class: "ask-option-label" }, option.label))),
			),
			other,
		);
	};
	const renderText = (field: TextField, index: number): HTMLElement => {
		const control: HTMLInputElement | HTMLTextAreaElement = field.multiline
			? h("textarea", { class: "input", attrs: { rows: String(field.rows), placeholder: field.placeholder, "aria-label": field.label || field.name } })
			: h("input", { class: "text", attrs: { type: "text", placeholder: field.placeholder, autocomplete: "off", "aria-label": field.label || field.name } });
		control.value = field.value;
		if (!field.multiline) onEnter(control as HTMLInputElement);
		readers[index] = () => ({ selected: [], custom: "", text: control.value });
		firstControls[index] = control;
		return h("div", { class: "form-field" }, field.label ? h("div", { class: "form-field-label" }, field.label) : null, control);
	};
	const renderField = (field: FormField): HTMLElement => {
		const index = form.fields.indexOf(field);
		const body = field.kind === "choice" ? renderChoice(field, index) : renderText(field, index);
		const error = h("div", { class: "form-error", attrs: { role: "alert" } });
		error.hidden = true;
		errorSlots[index] = error;
		return h("div", undefined, body, error);
	};
	const renderCard = (card: FormCard, index: number): HTMLElement => {
		const name = `${prefix}-card-${index}`;
		const choices = [
			{ label: card.yes, value: true as boolean | undefined },
			{ label: card.no, value: false as boolean | undefined },
			{ label: "Skip", value: undefined },
		].map(choice => {
			const control = h("input", { attrs: { type: "radio", name, value: String(choice.value) } });
			control.checked = choice.value === undefined;
			return { ...choice, control };
		});
		cardReaders[index] = () => choices.find(choice => choice.control.checked)?.value;
		return h(
			"div",
			{ class: "form-card" },
			...card.blocks.map(block => renderFormBlock(block, renderField)),
			h(
				"div",
				{ class: "form-card-actions" },
				...choices.map(choice =>
					h("label", { class: "ask-option" }, choice.control, h("span", { class: "ask-option-text" }, h("span", { class: "ask-option-label" }, choice.label))),
				),
			),
		);
	};
	const sections = form.sections.map(section => {
		const blocks = section.blocks.map(block => renderFormBlock(block, renderField));
		return section.title
			? h("fieldset", { class: "ask-question form-section" }, h("legend", undefined, section.title), ...blocks)
			: h("div", { class: "form-section" }, ...blocks);
	});
	const cards = form.cards.map(renderCard);
	return [...sections, ...cards, actions(h("button", { class: "primary", onClick: submit }, "Submit"), cancelButton(request.id, respond))];
}

function renderBody(request: InteractionRequest, respond: Respond, form: ParsedForm | undefined): HTMLElement[] {
	switch (request.kind) {
		case "confirm":
			return [
				...(request.message ? [h("div", { class: "text" }, request.message)] : []),
				actions(
					h("button", { class: "primary", onClick: () => respond(request.id, { kind: "confirmed", confirmed: true }) }, "Approve"),
					h("button", { class: "secondary", onClick: () => respond(request.id, { kind: "confirmed", confirmed: false }) }, "Deny"),
				),
			];
		case "select":
			return [
				h(
					"div",
					{ class: "select-options" },
					...request.options.map(option =>
						h(
							"button",
							{ class: "option", title: option.description ?? option.label, onClick: () => respond(request.id, { kind: "value", value: option.label }) },
							h("span", undefined, option.label),
							option.description ? h("span", { class: "meta" }, option.description) : null,
						),
					),
				),
				actions(cancelButton(request.id, respond)),
			];
		case "input": {
			const field = h("input", {
				class: "text",
				attrs: { type: "text", placeholder: request.placeholder ?? "", autocomplete: "off", "aria-label": request.title },
			});
			const submitValue = () => {
				const value = field.value;
				field.value = "";
				respond(request.id, { kind: "value", value });
			};
			field.addEventListener("keydown", event => {
				if (event.key === "Enter" && !event.isComposing) {
					event.preventDefault();
					submitValue();
				}
			});
			return [field, actions(h("button", { class: "primary", onClick: submitValue }, "Submit"), cancelButton(request.id, respond))];
		}
		case "editor": {
			const area = h("textarea", { class: "input", attrs: { rows: "6", "aria-label": request.title } });
			area.value = request.prefill ?? "";
			return [
				area,
				actions(
					h("button", { class: "primary", onClick: () => respond(request.id, { kind: "value", value: area.value }) }, "Submit"),
					cancelButton(request.id, respond),
				),
			];
		}
		case "ask":
			return renderAsk(request, respond);
		case "form":
			return renderForm(request, form ?? parseHtmlForm(request.html), respond);
	}
}

/**
 * Copies what the user entered (text, checked options) from `previous`'s fields to the same fields of `next`;
 * returns the control of `next` (field or button) that matches the focused one.
 */
function carryEntries(previous: HTMLElement, next: HTMLElement): HTMLElement | undefined {
	const before = previous.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement>("button, input, textarea");
	const after = next.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement>("button, input, textarea");
	if (before.length !== after.length) return undefined;
	let focusTarget: HTMLElement | undefined;
	before.forEach((control, index) => {
		const target = after[index];
		if (control.type === "checkbox" || control.type === "radio") (target as HTMLInputElement).checked = (control as HTMLInputElement).checked;
		else if (control.tagName !== "BUTTON") target.value = control.value;
		if (control === document.activeElement) focusTarget = target;
	});
	return focusTarget;
}

export interface InteractionsDeps {
	post(message: WebviewMessage): void;
	/** Reads `text` out through the screen-reader live region. */
	announce(text: string): void;
	/** Whether the user is typing in the composer (a new card must not steal focus then). */
	composerHasFocus(): boolean;
	focusComposer(): void;
}

/**
 * Pending OMP questions (confirm, select, input, editor, ask) as labelled cards above the composer, with
 * timeout countdowns. A new card is announced and focused unless the user is typing; answering, or a
 * focused card going away, returns focus to the composer; Escape cancels. A question shown again keeps
 * what the user entered and the focused control; one that cannot be shown is cancelled so OMP does not
 * wait for its timeout.
 */
export class InteractionsView {
	readonly element = h("div", { class: "interactions" });
	readonly #deps: InteractionsDeps;
	readonly #nodes = new Map<string, HTMLElement>();
	readonly #expiries = new Map<string, number>();
	#countdownTimer: number | undefined;
	#titleSequence = 0;

	constructor(deps: InteractionsDeps) {
		this.#deps = deps;
	}

	get size(): number {
		return this.#nodes.size;
	}

	ids(): string[] {
		return [...this.#nodes.keys()];
	}

	/** Shows `pending`, replacing the card of the same question; throws after cancelling a question it cannot show. */
	add(pending: PendingInteraction): void {
		const { request } = pending;
		const previous = this.#nodes.get(request.id);
		let el: HTMLElement;
		let title: string;
		try {
			const form = request.kind === "form" ? parseHtmlForm(request.html) : undefined;
			title =
				request.kind === "ask"
					? request.questions.length === 1
						? "Question"
						: `${request.questions.length} questions`
					: request.kind === "form"
						? formTitle(form ?? parseHtmlForm(request.html))
						: request.title;
			const titleId = `interaction-title-${++this.#titleSequence}`;
			el = h(
				"div",
				{ class: `interaction kind-${request.kind}`, attrs: { "data-id": request.id, role: "region", "aria-labelledby": titleId } },
				h(
					"div",
					{ class: "interaction-title" },
					h("span", { attrs: { id: titleId } }, title),
					h("span", { class: "spacer" }),
					h("span", { class: "countdown meta" }),
				),
				...renderBody(request, (id, response) => this.#respond(id, response), form),
			);
		} catch (error) {
			this.remove(request.id);
			this.#deps.post({ type: "respond", id: request.id, response: { kind: "cancelled" } });
			throw error;
		}
		el.addEventListener("keydown", event => {
			if (event.key !== "Escape" || event.isComposing) return;
			event.preventDefault();
			this.#respond(request.id, { kind: "cancelled" });
		});
		this.#nodes.set(request.id, el);
		if (previous) {
			const focusTarget = carryEntries(previous, el);
			previous.replaceWith(el);
			focusTarget?.focus();
		} else {
			this.element.append(el);
			this.#deps.announce(`OMP asks: ${title}`);
			if (!this.#userIsTyping()) el.querySelector<HTMLElement>("button, input, textarea")?.focus();
		}
		if (pending.expiresAt) {
			this.#expiries.set(request.id, pending.expiresAt);
			this.#countdownTimer ??= window.setInterval(() => this.#tick(), 1000);
		} else {
			this.#expiries.delete(request.id);
		}
		this.#tick();
	}

	/** True while focus is in the composer, a text-entry control, or the cards themselves, so a new card must not take it. */
	#userIsTyping(): boolean {
		if (this.#deps.composerHasFocus()) return true;
		const active = document.activeElement;
		if (!active) return false;
		if (this.element.contains(active)) return true;
		const contentEditable = active.getAttribute("contenteditable");
		return active.tagName === "INPUT" || active.tagName === "TEXTAREA" || (contentEditable !== null && contentEditable !== "false");
	}

	/** Drops the card; focus on it moves to the composer. */
	remove(id: string): void {
		const el = this.#nodes.get(id);
		if (el?.contains(document.activeElement)) this.#deps.focusComposer();
		el?.remove();
		this.#nodes.delete(id);
		this.#expiries.delete(id);
	}

	#respond(id: string, response: InteractionResponse): void {
		const el = this.#nodes.get(id);
		this.#deps.focusComposer();
		for (const control of el?.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement>("button, input, textarea") ?? [])
			control.disabled = true;
		this.#deps.post({ type: "respond", id, response });
	}

	#tick(): void {
		const now = Date.now();
		for (const [id, expiresAt] of this.#expiries) {
			const el = this.#nodes.get(id)?.querySelector(".countdown");
			if (el) el.textContent = `${Math.max(0, Math.ceil((expiresAt - now) / 1000))}s left`;
		}
		if (this.#expiries.size === 0) {
			window.clearInterval(this.#countdownTimer);
			this.#countdownTimer = undefined;
		}
	}
}
