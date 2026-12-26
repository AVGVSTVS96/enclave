import { sealAnswer } from "../src/answer.ts";
import { decode } from "../src/base64url.ts";

const EMAIL = /^e-?mail$/iu;
const USERNAME = /^(?:user(?:name)?|login|account)$/iu;
const LINE_BREAK = /\r\n?|\n/u;
const WORD_BREAK = /[\s_-]+/u;
const ACRONYM = /^(?:ssn|pin|cvv|cvc|api|id|url|iban|ein)$/iu;
const GONE = 410;
const TOO_LARGE = 413;

const root = document.documentElement;
const link = new URLSearchParams(location.hash.slice(1));
const from = link.get("from")?.trim();
const name = link.get("name");
const fields = link.getAll("field");

const required = <T extends Element>(element: T | null, what: string): T => {
  if (element === null) {
    throw new Error(`the page has no ${what}`);
  }

  return element;
};

const parseKey = (key: string | null) => {
  let bytes: Uint8Array<ArrayBuffer> | undefined;

  try {
    bytes = decode(key ?? "");
  } catch {
    bytes = undefined;
  }

  return bytes?.length === 32 ? bytes : undefined;
};

const supported = async () => {
  try {
    await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"]);

    return true;
  } catch {
    return false;
  }
};

const labelFor = (field: string) => {
  if (field === "totp") {
    return "2FA setup key";
  }

  const text = field
    .split(WORD_BREAK)
    .filter(Boolean)
    .map((word) => (ACRONYM.test(word) ? word.toUpperCase() : word))
    .join(" ");

  return text ? text.charAt(0).toUpperCase() + text.slice(1) : field;
};

const secretField = (
  input: HTMLInputElement,
  reveal: HTMLButtonElement,
  clear: HTMLButtonElement,
) => {
  const editor = document.createElement("textarea");

  Object.assign(editor, {
    id: input.id,
    required: true,
    autocomplete: "off",
    autocapitalize: "off",
    autocorrect: false,
    spellcheck: false,
    rows: 3,
  });

  // WHY: A textarea normalizes CRLF and exposes its value to screen readers even when visually masked.
  let multiline = "";

  const render = () => {
    const masked = input.type === "password";

    reveal.textContent = masked ? "Show" : "Hide";
    clear.hidden = !masked || !multiline;
    input.readOnly = masked && multiline !== "";
    input.required = !multiline;
    input.placeholder = multiline ? `${multiline.split(LINE_BREAK).length} lines` : "";

    if (!masked && multiline) {
      editor.value = multiline;
      input.replaceWith(editor);
    } else {
      editor.value = "";
      editor.replaceWith(input);
    }
  };

  reveal.hidden = false;
  reveal.addEventListener("click", () => {
    input.type = input.type === "password" ? "text" : "password";

    if (editor.isConnected && !LINE_BREAK.test(multiline)) {
      input.value = multiline;
      multiline = "";
    }

    render();
  });

  editor.addEventListener("input", () => {
    multiline = editor.value;
  });

  input.addEventListener("paste", (event) => {
    const text = event.clipboardData?.getData("text/plain") ?? "";

    if (!LINE_BREAK.test(text)) {
      return;
    }

    event.preventDefault();
    const before = input.value.slice(0, input.selectionStart ?? input.value.length);
    const after = input.value.slice(input.selectionEnd ?? input.value.length);

    multiline = before + text + after;
    input.value = "";
    render();

    if (editor.isConnected) {
      editor.focus();
    }
  });

  const forget = () => {
    multiline = "";
    input.value = "";
    render();
  };

  clear.addEventListener("click", () => {
    forget();
    input.focus();
  });
  input.addEventListener("keydown", (event) => {
    if (multiline && (event.key === "Backspace" || event.key === "Delete")) {
      forget();
    }
  });
  input.form?.addEventListener("reset", forget);

  return () => multiline || input.value;
};

const addField = (field: string, index: number) => {
  const template = required(document.querySelector<HTMLTemplateElement>("#field"), "#field");
  const row = document.importNode(template.content, true);
  const label = required(row.querySelector("label"), "label");
  const input = required(row.querySelector("input"), "input");
  const reveal = required(row.querySelector<HTMLButtonElement>(".reveal"), "reveal button");
  const clear = required(row.querySelector<HTMLButtonElement>(".clear"), "clear button");

  label.textContent = labelFor(field);
  input.id = `field-${index}`;
  label.htmlFor = input.id;
  required(document.querySelector("#fields"), "#fields").append(row);

  if (EMAIL.test(field)) {
    input.type = "email";
  } else if (USERNAME.test(field)) {
    input.type = "text";
  } else {
    input.type = "password";

    return secretField(input, reveal, clear);
  }

  input.addEventListener("paste", (event) => {
    if (LINE_BREAK.test(event.clipboardData?.getData("text/plain") ?? "")) {
      event.preventDefault();
      input.setCustomValidity("Paste a single line in this field.");
      input.reportValidity();
    }
  });
  input.addEventListener("input", () => {
    input.setCustomValidity("");
  });

  return () => input.value;
};

const failureMessage = (status: number | undefined) =>
  status === TOO_LARGE
    ? "That’s too long to send here."
    : "Couldn’t confirm delivery. Check your connection and try again.";

const post = async (body: Uint8Array<ArrayBuffer>) => {
  let response: Response | undefined;

  try {
    response = await fetch(location.pathname, { body, method: "POST" });
  } catch {
    response = undefined;
  }

  return response;
};

const ask = (askedFor: string, asked: string[], publicKey: Uint8Array<ArrayBuffer>) => {
  const form = required(document.querySelector("form"), "form");
  const send = required(form.querySelector<HTMLButtonElement>(".send"), ".send");
  const decline = required(form.querySelector<HTMLButtonElement>(".decline"), ".decline");
  const error = required(form.querySelector<HTMLElement>(".error"), ".error");
  const inputs = asked.map((field, index) => ({ field, read: addField(field, index) }));
  const canDecline = link.get("v") === "2";
  let sealed: { answer: string; body: Uint8Array<ArrayBuffer> } | undefined;

  const showError = (message: string) => {
    error.textContent = message;
    error.hidden = false;
  };

  const submit = async (declined: boolean) => {
    const values = declined
      ? {}
      : Object.fromEntries(inputs.map(({ field, read }) => [field, read()]));

    const answer = JSON.stringify(values);

    if (sealed?.answer !== answer) {
      sealed = { answer, body: await sealAnswer(publicKey, askedFor, values) };
    }

    const { body } = sealed;
    const response = await post(body);

    if (response?.status === GONE) {
      root.dataset.state = "gone";
    } else if (response?.ok === true) {
      for (const bytes of document.querySelectorAll(".bytes")) {
        bytes.textContent = String(body.length);
      }

      root.dataset.state = declined ? "declined" : "sent";
    } else {
      showError(failureMessage(response?.status));

      return;
    }

    form.reset();
    sealed = undefined;
  };

  if (from !== undefined && from !== "") {
    const requester = required(document.querySelector<HTMLElement>("#requester"), "#requester");

    required(requester.querySelector("bdi"), "bdi").textContent = from;
    requester.hidden = false;
    required(form.querySelector("#trust"), "#trust").textContent =
      "Anyone can choose the sender’s name. Only send if you know who asked.";
  }

  if (link.get("to") === "proton") {
    required(form.querySelector("#reuse"), "#reuse").textContent =
      "The sender says they’ll save your answer in Proton Pass for later use.";
  }

  decline.hidden = !canDecline;
  required(document.querySelector("#name"), "#name").textContent = askedFor;
  root.dataset.state = "ask";

  const unexpected = () => {
    showError("Something went wrong on this page. Reload it and try again.");
  };

  const submitOnce = async (declined: boolean) => {
    send.disabled = true;
    decline.disabled = true;
    error.hidden = true;

    try {
      await submit(declined);
    } catch {
      unexpected();
    } finally {
      send.disabled = false;
      decline.disabled = false;
    }
  };

  form.addEventListener("submit", (event) => {
    event.preventDefault();

    if (!send.disabled) {
      submitOnce(canDecline && event.submitter === decline).catch(unexpected);
    }
  });
};

const start = async () => {
  const publicKey = parseKey(link.get("key"));

  if (
    name === null ||
    !name.trim() ||
    fields.length === 0 ||
    fields.some((field) => !field.trim()) ||
    new Set(fields).size !== fields.length ||
    !publicKey
  ) {
    root.dataset.state = "broken";
  } else if (await supported()) {
    ask(name, fields, publicKey);
  } else {
    root.dataset.state = "old";
  }
};

if (root.dataset.state === "open") {
  start().catch(() => {
    root.dataset.state = "broken";
  });
}
