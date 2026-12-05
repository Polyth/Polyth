// The one page-side script both engines evaluate: the hit test, the region
// query and the page snapshot's element list share its selector and role rules.
// It must stay self-contained: engines serialize this function into the page.

/** Page-side hit-test / focus inspect, or with `snapshot` the visible elements
 *  of the top document. */
export function describeHit(args: { x?: number; y?: number; preferFocus?: boolean; focusedOnly?: boolean; region?: { x: number; y: number; width: number; height: number }; snapshot?: { max: number } }): Record<string, unknown> {
  const quote = (value: string) =>
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(value)
      : value.replace(/[^a-zA-Z0-9_-]/g, (char) => `\\${char}`);
  const unique = (selector: string) => {
    try { return document.querySelectorAll(selector).length === 1; } catch { return false; }
  };
  const selectorFor = (node: Element): string => {
    const testId = node.getAttribute("data-testid");
    if (testId) {
      const candidate = `[data-testid="${testId.replace(/["\\]/g, "\\$&")}"]`;
      if (unique(candidate)) return candidate;
    }
    if (node.id) {
      const candidate = `#${quote(node.id)}`;
      if (unique(candidate)) return candidate;
    }
    const parts: string[] = [];
    let current: Element | null = node;
    while (current && current !== document.documentElement) {
      let part = current.tagName.toLowerCase();
      const parent: Element | null = current.parentElement;
      if (parent) {
        const siblings = [...parent.children].filter((child) => child.tagName === current!.tagName);
        if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
      }
      parts.unshift(part);
      const candidate = parts.join(" > ");
      if (unique(candidate)) return candidate;
      current = parent;
    }
    return parts.join(" > ") || node.tagName.toLowerCase();
  };
  const isEditable = (node: Element): boolean => {
    if (!(node instanceof HTMLElement)) return false;
    if (node.isContentEditable) return true;
    const tag = node.tagName.toLowerCase();
    if (tag === "textarea" || tag === "select") return true;
    if (tag === "input") {
      const type = (node.getAttribute("type") ?? "text").toLowerCase();
      return !["button", "submit", "reset", "checkbox", "radio", "file", "image", "hidden", "range", "color"].includes(type);
    }
    return false;
  };
  const roleFor = (element: Element, tag: string): string | undefined => {
    const implicitRole: Record<string, string> = {
      a: "link", button: "button", select: "combobox", textarea: "textbox",
      img: "img", nav: "navigation", main: "main", form: "form",
    };
    return element.getAttribute("role")
      ?? (tag === "input"
        ? ((element.getAttribute("type") ?? "text") === "checkbox" ? "checkbox" : "textbox")
        : implicitRole[tag]);
  };
  const describe = (element: Element | null): Record<string, unknown> => {
    if (!(element instanceof Element) || element === document.body || element === document.documentElement) {
      return {};
    }
    const tag = element.tagName.toLowerCase();
    const role = roleFor(element, tag);
    const labelledBy = (element.getAttribute("aria-labelledby") ?? "").split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? "").join(" ").trim();
    const name = element.getAttribute("aria-label")
      ?? (labelledBy || (element as HTMLInputElement).labels?.[0]?.textContent?.trim())
      ?? element.getAttribute("alt")
      ?? element.getAttribute("title")
      ?? (element.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 160);
    const rect = element.getBoundingClientRect();
    const attributes: Record<string, string> = Object.fromEntries(
      ["id", "class", "data-testid", "name", "type", "aria-label", "title", "contenteditable", "href", "src"]
        .map((key) => [key, element.getAttribute(key)] as const)
        .filter((entry): entry is readonly [string, string] => entry[1] !== null)
        .map(([key, value]) => [key, value.slice(0, 300)]),
    );
    const editable = isEditable(element);
    if (editable && !attributes.contenteditable && element instanceof HTMLElement && element.isContentEditable) {
      attributes.contenteditable = "true";
    }
    return {
      selector: selectorFor(element),
      tag,
      ...(role ? { role } : {}),
      ...(name ? { name } : {}),
      text: (element.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 500),
      editable,
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      documentBounds: {
        x: Math.round(rect.x + window.scrollX), y: Math.round(rect.y + window.scrollY),
        width: Math.round(rect.width), height: Math.round(rect.height),
      },
      attributes,
    };
  };
  if (args.snapshot) {
    const max = args.snapshot.max;
    const scroll = { x: Math.round(window.scrollX), y: Math.round(window.scrollY) };
    if (!(max > 0) || !document.body) return { scroll, elements: [] };
    // Strings leave the page longer than the snapshot keeps them, so the server
    // redacts a secret whole before it cuts to the final length.
    const limit = 2_000;
    // Controls that hold what a person typed or chose.
    const fieldSelector = 'input, textarea, select, [contenteditable], [role="textbox"], [role="searchbox"], [role="combobox"]';
    const pointable = `${fieldSelector}, a[href], button, summary, label, [role], [tabindex], img, svg, video, canvas, picture, iframe, `
      + "h1, h2, h3, h4, h5, h6, li, td, th, main, nav, header, footer, aside, section, article, form, dialog, [data-testid], [id]";
    const skipped = new Set(["html", "body", "script", "style", "meta", "link", "noscript", "template", "br"]);
    const namedByContent = new Set(["a", "button", "summary", "label", "h1", "h2", "h3", "h4", "h5", "h6", "li", "td", "th", "option",
      "link", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "heading", "checkbox", "radio", "switch", "treeitem", "cell"]);
    const collapse = (value: string) => value.replace(/\s+/g, " ").trim().slice(0, limit);
    const isField = (node: Element) => node.matches(fieldSelector) || (node as HTMLElement).isContentEditable === true;
    // Everything under an editable region or a form control is typed content.
    const insideField = (node: Element): boolean => {
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        if ((parent as HTMLElement).isContentEditable === true
          || parent.matches('textarea, select, [role="textbox"], [role="searchbox"]')) return true;
      }
      return false;
    };
    const fadedCache = new Map<Element, boolean>();
    const faded = (node: Element | null): boolean => {
      if (!node) return false;
      let known = fadedCache.get(node);
      if (known === undefined) {
        known = getComputedStyle(node).opacity === "0" || faded(node.parentElement);
        fadedCache.set(node, known);
      }
      return known;
    };
    const hidden = (node: Element) => {
      const style = getComputedStyle(node);
      return style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || faded(node);
    };
    // textContent without anything a person typed.
    const readText = (root: Element, onlyVisible: boolean): string => {
      if (insideField(root)) return "";
      let out = "";
      let budget = 500;
      const walk = (node: Node) => {
        if (budget <= 0 || out.length >= limit) return;
        budget -= 1;
        if (node.nodeType === 3) { out += node.nodeValue ?? ""; return; }
        if (!(node instanceof Element) || isField(node) || node.matches("script, style, noscript, template")) return;
        if (onlyVisible && hidden(node)) return;
        for (const child of Array.from(node.childNodes)) walk(child);
      };
      walk(root);
      return collapse(out);
    };
    const nameFor = (node: Element, field: boolean, role: string | undefined): string => {
      const attribute = (key: string) => collapse(node.getAttribute(key) ?? "");
      const labelledBy = (node.getAttribute("aria-labelledby") ?? "").split(/\s+/)
        .map((id) => { const target = id ? document.getElementById(id) : null; return target ? readText(target, false) : ""; })
        .join(" ");
      const label = (node as HTMLInputElement).labels?.[0];
      const explicit = attribute("aria-label") || collapse(labelledBy) || (label ? readText(label, false) : "");
      if (explicit) return explicit;
      if (field) return attribute("title") || attribute("placeholder");
      return attribute("alt") || attribute("title")
        || (namedByContent.has(node.tagName.toLowerCase()) || namedByContent.has(role ?? "") ? readText(node, true) : "");
    };
    const found: Array<{ node: Element; rect: DOMRect; field: boolean; text: string; order: number }> = [];
    for (const node of Array.from(document.querySelectorAll("body *")).slice(0, 10_000)) {
      if (skipped.has(node.tagName.toLowerCase())) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4 || rect.right <= 0 || rect.bottom <= 0
        || rect.left >= window.innerWidth || rect.top >= window.innerHeight) continue;
      if (insideField(node)) continue;
      const field = isField(node);
      const text = field ? "" : collapse(Array.from(node.childNodes)
        .filter((child) => child.nodeType === 3).map((child) => child.nodeValue ?? "").join(" "));
      if (!field && !text && !node.matches(pointable)) continue;
      if (hidden(node)) continue;
      found.push({ node, rect, field, text, order: found.length });
    }
    // Too many: the largest boxes are containers, so they go first.
    const area = (entry: (typeof found)[number]) => entry.rect.width * entry.rect.height;
    const kept = found.length > max
      ? [...found].sort((a, b) => area(a) - area(b)).slice(0, max).sort((a, b) => a.order - b.order)
      : found;
    const elements = kept.map(({ node, rect, field, text }) => {
      const tag = node.tagName.toLowerCase();
      const role = roleFor(node, tag);
      const name = nameFor(node, field, role);
      const left = Math.round(Math.max(0, rect.left));
      const top = Math.round(Math.max(0, rect.top));
      return {
        selector: selectorFor(node),
        tag,
        ...(role ? { role } : {}),
        ...(name ? { name } : {}),
        ...(text ? { text } : {}),
        bounds: {
          x: left,
          y: top,
          width: Math.round(Math.min(window.innerWidth, rect.right)) - left,
          height: Math.round(Math.min(window.innerHeight, rect.bottom)) - top,
        },
      };
    });
    return { scroll, elements };
  }
  if (args.region) {
    const box = args.region;
    const hits: Array<{ node: Element; area: number }> = [];
    for (const node of Array.from(document.querySelectorAll("body *")).slice(0, 10_000)) {
      if (["script", "style", "meta", "link", "noscript"].includes(node.tagName.toLowerCase())) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1 || rect.right <= box.x || rect.left >= box.x + box.width
        || rect.bottom <= box.y || rect.top >= box.y + box.height) continue;
      const style = getComputedStyle(node);
      if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0") continue;
      hits.push({ node, area: rect.width * rect.height });
    }
    // Prefer actual blocks inside the selection over their page-sized ancestors.
    const elements = hits.sort((a, b) => a.area - b.area).slice(0, 12).map(({ node }) => describe(node));
    const text = [...new Set(elements.map((el) => String(el.text || el.name || "")).filter(Boolean))].join("\n").slice(0, 4_000);
    return { elements, text };
  }
  const active = document.activeElement instanceof Element ? document.activeElement : null;
  const hit = typeof args.x === "number" && typeof args.y === "number"
    ? document.elementFromPoint(args.x, args.y)
    : null;
  const focusedEditable = Boolean(
    active
    && active !== document.body
    && active !== document.documentElement
    && isEditable(active),
  );
  // Post-click/press typing state must not fall back to elementFromPoint on a
  // new document after navigation — a coincidental input at the old coordinates
  // is not the focused field.
  const element = args.focusedOnly
    ? (focusedEditable ? active : null)
    : (args.preferFocus && focusedEditable ? active : (hit ?? active));
  return describe(element);
}
