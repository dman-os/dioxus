// The root interpreter class that holds state about the mapping between DOM and VirtualDom
// This always lives in the JS side of things, and is extended by the native and web interpreters

import { setAttributeInner } from "./set_attribute";

export type NodeId = number;

// Attribute that makes an element stand in for the document's scroller: `data-dioxus-scroll-proxy`
// = "document". Standard Dioxus can only observe and drive an element's scroll, but some UI must
// scroll the document itself (a nested `overflow: auto` element gets no momentum scrolling in
// some engines, WebKitGTK among them). On a proxy element:
//   - `scroll`/`scrollend` listeners receive the window's scroll, and the event data (see
//     `serializeScrollEvent`) is read from `document.scrollingElement`;
//   - `resize` listeners receive the viewport's size, observed on a fixed full-viewport
//     sentinel, so the entry's boxes are the viewport's (what the document scroller's
//     client box is);
//   - the mounted scroll commands (`native.ts`) act on the document scroller.
// The proxy element itself needs no scroll or size of its own.
export const SCROLL_PROXY_ATTRIBUTE = "data-dioxus-scroll-proxy";
const VIEWPORT_SCROLL_EVENTS = ["scroll", "scrollend"];

// Host styles in shadow roots.
//
// A shadow root hides the document's stylesheets from its subtree, so a micro that styles itself
// with the host's utility classes (the kit/Tailwind bundle and theme) would render unstyled.
// Every mount's root therefore adopts the host's stylesheets as constructable sheets. There is
// ONE shared set, not a copy per mount: `adoptedStyleSheets` holds references, and rebuilding a
// shared sheet with `replaceSync` restyles every mount at once.
//
// Cascade, lowest to highest precedence:
//   1. `@layer host`: every rule of the host document's sheets. Layered rules lose to every
//      unlayered rule, so (the host's own layers, a design system's `reset`, `tokens`, `kit` and
//      `user`, nest inside it as `host.reset`, `host.tokens`, `host.kit`, `host.user`; the layer
//      is named `host` so that a host layer called `kit` does not read as `kit.kit`)
//   2. the shared @layer user sheet, supplied once by the host's ct-style;
//   3. the mount's private unlayered sheet (including a native draft preview)
//      beats both layers. The user sheet never needs copying into a mount.
// `@layer host, user;` is declared first so a top-level `@layer user` block outranks everything
// the host brought, whatever order it arrives in.
//
// The flow is one way: the shared sheets are only ever adopted INTO shadow roots, so a micro's
// CSS (inside its root) never reaches the document or another mount.
export const HOST_LAYER = "host";
let hostSheet: CSSStyleSheet | undefined;
let hostDirty = true;

// Flattens a sheet's rules to text, following `@import` into the imported sheet (which
// `replaceSync` would refuse as an `@import`). A sheet whose rules the browser withholds
// (cross-origin without CORS) cannot be adopted by any means, so it is skipped.
function sheetText(sheet: CSSStyleSheet): string {
  let rules: CSSRuleList;
  try {
    rules = sheet.cssRules;
  } catch {
    return "";
  }
  let text = "";
  for (const rule of Array.from(rules)) {
    text +=
      rule instanceof CSSImportRule && rule.styleSheet
        ? sheetText(rule.styleSheet)
        : rule.cssText;
    text += "\n";
  }
  return text;
}

function rebuildHost() {
  const text = Array.from(document.styleSheets, sheetText).join("");
  hostSheet ??= new CSSStyleSheet();
  hostSheet.replaceSync(`@layer ${HOST_LAYER}, user;\n@layer ${HOST_LAYER} {\n${text}}`);
  hostDirty = false;
}

// A sheet appearing, disappearing or finishing loading marks the host sheet dirty; the rebuild runs
// once per burst, in a microtask. Only `<head>` (and the root's direct children) is watched:
// sheets belong there, and watching the whole document would fire on every UI mutation.
let rebuildQueued = false;
function markHostDirty() {
  hostDirty = true;
  if (rebuildQueued) return;
  rebuildQueued = true;
  queueMicrotask(() => {
    rebuildQueued = false;
    rebuildHost();
  });
}
// Starts watching on first use, not at load: the bundle may be evaluated before the document
// has a `<head>` (a webview's initialization script), and an unused interpreter costs nothing.
let hostWatching = false;
function watchHost() {
  if (hostWatching) return;
  hostWatching = true;
  const sheetObserver = new MutationObserver(markHostDirty);
  sheetObserver.observe(document.documentElement, { childList: true });
  sheetObserver.observe(document.head, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["href", "media", "disabled"],
  });
  // A `<link>` adds its rules when it finishes loading, which is after it was inserted.
  document.addEventListener(
    "load",
    (event) => {
      if (event.target instanceof HTMLLinkElement) markHostDirty();
    },
    true,
  );
}

function hostSheets(): CSSStyleSheet[] {
  watchHost();
  if (hostDirty) rebuildHost();
  return [hostSheet as CSSStyleSheet];
}

// A constructable sheet is not an inline style element, so a mount can supply
// private rules under a style-src-elem 'self' policy.
const ownSheets = new WeakMap<ShadowRoot, CSSStyleSheet>();

// Host-generated bindings are a reserved vocabulary. Never register arbitrary guest tags.
const mountTag = /^ct-[a-z0-9-]+-[0-9a-f]{8}$/;
const mountSheet = 'data-ct-sheet';
const userSheetAttribute = 'data-ct-user-sheet';
// The DOM types in some of the supported TS releases predate scoped registries.
type ScopedRegistry = CustomElementRegistry & { initialize(node: Node): void };
function registryOf(root: ShadowRoot | Document): CustomElementRegistry | null {
  return (root as ShadowRoot & { customElementRegistry?: CustomElementRegistry }).customElementRegistry ?? null;
}

// WebKit can expose initialize() but still throw on construction. Check the
// actual registry association once, including engines that ignore the option.
function supportsScopedMounts(): boolean {
  if (!globalThis.CustomElementRegistry || !('initialize' in CustomElementRegistry.prototype)) return false;
  try {
    const registry = new CustomElementRegistry();
    const root = document.createElement('div').attachShadow({mode: 'open', customElementRegistry: registry});
    return registryOf(root) === registry;
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
}
const scoped = supportsScopedMounts();
let userSheet: CSSStyleSheet | undefined;

function themeSheet(): CSSStyleSheet {
  return userSheet ??= new CSSStyleSheet();
}

// Non-composed events (e.g. change) need delegation inside the mount. Two
// interpreters can share a document but not their node ids or event streams.
const mountOwners = new WeakMap<Element, BaseInterpreter>();

// Dioxus builds detached trees bottom-up. Children need their destination before
// a host is upgraded, but the host's registry depends on where it will land.
// Give it an open root now and defer only the definition to insertion time.
class CtMount extends HTMLElement {
  static observedAttributes = [mountSheet];

  static prepare(element: HTMLElement) {
    if (element.shadowRoot) return;
    const root = element.attachShadow(scoped
      ? { mode: 'open', customElementRegistry: new CustomElementRegistry() }
      : { mode: 'open' });
    const own = new CSSStyleSheet();
    ownSheets.set(root, own);
    root.adoptedStyleSheets = [...hostSheets(), themeSheet(), own];
  }

  constructor() {
    super();
    CtMount.prepare(this);
  }

  // Children are built and listen before the mount is inserted, so the root is adopted on
  // connection, when every listener it holds is known. A mount that is removed and inserted
  // again is adopted again; one that goes away takes its delegated listeners with it.
  connectedCallback() {
    mountOwners.get(this)?.adoptShadowRoot(this.shadowRoot!);
  }

  disconnectedCallback() {
    mountOwners.get(this)?.dropShadowRoot(this.shadowRoot!);
  }

  attributeChangedCallback(_name: string, _old: string | null, text: string | null) {
    ownSheets.get(this.shadowRoot!)!.replaceSync(text ?? '');
  }
}

// Native styles are rendered below their mount, often several components deep.
// A reserved, hidden element publishes on connection (before paint), never from
// detached templates. Guest admission excludes both this tag and its attributes.
const styleTag = 'ct-style';
const sheetOwners = new WeakMap<CSSStyleSheet, CtStyle>();
class CtStyle extends HTMLElement {
  static observedAttributes = [mountSheet, userSheetAttribute];
  private local?: CSSStyleSheet;

  connectedCallback() {
    const root = this.getRootNode();
    if (root instanceof ShadowRoot) this.local = ownSheets.get(root);
    for (const name of CtStyle.observedAttributes) {
      if (this.hasAttribute(name)) this.update(name, this.getAttribute(name));
    }
  }

  attributeChangedCallback(name: string, old: string | null, text: string | null) {
    if (this.isConnected && old !== text) this.update(name, text);
  }

  disconnectedCallback() {
    this.update(mountSheet, null);
    this.update(userSheetAttribute, null);
    this.local = undefined;
  }

  private update(name: string, text: string | null) {
    const shared = name === userSheetAttribute;
    const sheet = shared ? themeSheet() : this.local;
    if (!sheet) return;
    if (text === null) {
      // A replacement may have already taken ownership before the old node left.
      if (sheetOwners.get(sheet) !== this) return;
      sheetOwners.delete(sheet);
    } else {
      sheetOwners.set(sheet, this);
    }
    sheet.replaceSync(shared && text ? `@layer user {\n${text}\n}` : text ?? '');
  }
}

function defineBinding(registry: CustomElementRegistry, tag: string) {
  const base: typeof HTMLElement = tag === styleTag ? CtStyle : CtMount;
  const existing = registry.get(tag);
  if (!existing) {
    // A registry rejects defining a second name with the same constructor.
    registry.define(tag, class extends base {});
  } else if (!(existing.prototype instanceof base)) {
    throw new Error(`Foreign definition of reserved binding ${tag}`);
  }
}

// Only detached subtrees with pending mounts carry bookkeeping. Ordinary DOM
// insertions need neither a tree walk nor a scan of all active shadow roots.
const pendingMounts = new WeakMap<Node, HTMLElement[]>();
function isBinding(tag: string) {
  return tag === styleTag || mountTag.test(tag);
}

function createMount(tag: string, owner: BaseInterpreter): HTMLElement {
  if (!scoped) defineBinding(customElements, tag);
  const element = document.createElement(tag, scoped ? {customElementRegistry: null} : undefined);
  if (tag !== styleTag) {
    mountOwners.set(element, owner);
    if (scoped) CtMount.prepare(element);
    element.setAttribute('data-ct-mount', '');
  }
  if (scoped) pendingMounts.set(element, [element]);
  return element;
}

function bindMounts(node: Node, parent: Node) {
  const pending = pendingMounts.get(node);
  if (!pending) return;
  pendingMounts.delete(node);
  const root = parent.getRootNode();
  if (!(root instanceof ShadowRoot || root instanceof Document)) {
    const earlier = pendingMounts.get(root);
    if (earlier) earlier.push(...pending);
    else pendingMounts.set(root, pending);
    return;
  }
  const registry = (registryOf(root) ?? customElements) as ScopedRegistry;
  for (const element of pending) {
    defineBinding(registry, element.localName);
    registry.initialize(element);
  }
}

// Other custom elements own their internals. Append, walk and clone only
// their light children, even when they expose an open shadow root.
export function childContainer(node: Node): Node {
  const element = node as Element;
  return mountOwners.has(element) ? element.shadowRoot! : node;
}

// The container a child of an owned mount belongs in: a `slot` attribute (including
// `slot=""`) keeps the child in the host's light DOM where the platform assigns it to a
// matching `<slot>`; every other child is shadow content of the mount itself.
function slotDestination(host: Element, node: Node): Node {
  const slot = node instanceof Element ? node.getAttribute("slot") : null;
  return slot !== null ? host : host.shadowRoot!;
}

// The logical children of an owned mount: insertion order across its light DOM and its
// shadow root, which `child(index)`, cloning and anchored edits address. The list is
// created only once a slotted child arrives — before that the shadow root's children
// already are the logical sequence — and is authoritative from then on.
const logicalChildren = new WeakMap<Element, Node[]>();

function ensureLogicalChildren(host: Element): Node[] {
  let list = logicalChildren.get(host);
  if (!list) {
    list = Array.from(host.shadowRoot!.childNodes);
    logicalChildren.set(host, list);
  }
  return list;
}

// The sequence to insert `items` into. If this insertion is what creates the list, the
// snapshot saw the moving items still standing in the shadow root, so they come back
// out here and rejoin below at the position the insertion gives them. (Entries in a
// list that already existed were retired by `detachLogical`.)
function sequenceFor(host: Element, items: StackEntry[]): Node[] {
  if (logicalChildren.has(host)) return logicalChildren.get(host)!;
  const fresh = ensureLogicalChildren(host);
  for (const [node] of items) {
    const at = fresh.indexOf(node);
    if (at !== -1) fresh.splice(at, 1);
  }
  return fresh;
}

// The owned mount whose direct children contain `node` (in either container), or null.
function ownedHostOf(node: Node): Element | null {
  const parent = node.parentNode;
  const host = parent instanceof ShadowRoot ? parent.host : parent;
  return host instanceof Element && mountOwners.has(host) ? host : null;
}

// A move retires the sequence entry where the node lives now: Dioxus reparents and
// reorders existing nodes rather than recreating them, and both the old mount's walk
// and this one's positions must stop counting it. Called before the position of any
// anchor is read, because removing an earlier entry shifts it.
function detachLogical(node: Node) {
  const host = ownedHostOf(node);
  const list = host ? logicalChildren.get(host) : undefined;
  if (!list) return;
  const at = list.indexOf(node);
  if (at !== -1) list.splice(at, 1);
}

// Place `node` in its container at logical position `at`: the cursor is the node already
// living in that container closest after `at`, which keeps each container's physical
// order equal to the logical order.
function placeLogical(host: Element, list: Node[], at: number, node: Node, into: Node) {
  let cursor: Node | null = null;
  for (let index = at; index < list.length; index++) {
    if (list[index].parentNode === into) {
      cursor = list[index];
      break;
    }
  }
  if (scoped) bindMounts(node, into);
  into.insertBefore(node, cursor);
}

// Insert `items` at logical position `at` of an owned mount, each into the container its
// slot chooses.
function insertLogical(host: Element, list: Node[], at: number, items: StackEntry[]) {
  let position = at;
  for (const [node] of items) {
    placeLogical(host, list, position, node, slotDestination(host, node));
    list.splice(position, 0, node);
    position++;
  }
}

// Element decorated with the listener bookkeeping properties that the
// interpreter attaches at runtime.
interface ListenerElement extends Element {
  listening?: number;
}

// One delegated event name: how many elements listen for it, and the callback each root
// listens with.
interface DelegatedListener {
  active: number;
  callbacks: Map<EventTarget, EventListener>;
}

// A stack entry pairs a DOM node with the ElementId it was pushed under, or
// `null` for nodes pushed positionally (e.g. cloned template children).
type StackEntry = [Node, NodeId | null];

export class BaseInterpreter {
  // non bubbling events listen at the element the listener was created at
  global: {
    [key: string]: DelegatedListener;
  };
  // bubbling events can listen at the root element
  local: {
    [key: string]: {
      [key: string]: EventListener;
    };
  };

  // Only this interpreter's connected mounts, never other components' roots.
  shadowRoots: Set<ShadowRoot>;

  root: HTMLElement;
  handler: EventListener;
  resizeObserver: ResizeObserver;
  intersectionObserver: IntersectionObserver;

  // Elements marked `SCROLL_PROXY_ATTRIBUTE` that have a listener, fed by the window's scroll and
  // the viewport sentinel's size. The window listener and the sentinel exist only while this is
  // non-empty.
  scrollProxies: Set<Element>;
  viewportSentinel: HTMLElement | undefined;
  viewportScrollHandler: EventListener | undefined;

  nodes: Node[];
  stack: StackEntry[];

  // sledgehammer is generating this...
  m: any;

  constructor() {}

  initialize(root: HTMLElement, handler: EventListener | null = null) {
    this.global = {};
    this.local = {};
    this.shadowRoots = new Set();
    this.scrollProxies = new Set();
    this.root = root;

    this.nodes = [root];
    this.stack = [[root, 0]];

    this.handler = handler;

    // make sure to set the root element's ID so it still registers events
    root.setAttribute("data-dioxus-id", "0");
  }

  handleResizeEvent(entry: ResizeObserverEntry) {
    // The sentinel's size is the viewport's: every proxy receives it as its own.
    const targets =
      entry.target === this.viewportSentinel
        ? this.liveScrollProxies()
        : [entry.target];

    for (const target of targets) {
      target.dispatchEvent(
        new CustomEvent<ResizeObserverEntry>("resize", {
          bubbles: false,
          detail: entry,
        }),
      );
    }
  }

  // The registered proxies still in the document. A removed element's listeners are dropped with
  // it, but a subtree removed under it never reports each node, so disconnection is the signal.
  liveScrollProxies(): Element[] {
    for (const proxy of this.scrollProxies) {
      if (!proxy.isConnected) this.scrollProxies.delete(proxy);
    }
    if (this.scrollProxies.size === 0) this.stopViewportWatch();
    return Array.from(this.scrollProxies);
  }

  registerScrollProxy(element: Element) {
    if (this.scrollProxies.has(element)) return;
    this.scrollProxies.add(element);
    if (this.viewportScrollHandler) return;
    this.viewportScrollHandler = (event) => {
      for (const proxy of this.liveScrollProxies()) {
        proxy.dispatchEvent(new Event(event.type, { bubbles: false }));
      }
    };
    for (const name of VIEWPORT_SCROLL_EVENTS) {
      window.addEventListener(name, this.viewportScrollHandler, {
        passive: true,
      });
    }
    // `position: fixed` with every inset 0 spans the viewport less its scrollbars, which is the
    // document scroller's client box.
    const sentinel = document.createElement("div");
    sentinel.setAttribute("aria-hidden", "true");
    sentinel.style.cssText =
      "position:fixed;inset:0;visibility:hidden;pointer-events:none;";
    document.body.append(sentinel);
    this.viewportSentinel = sentinel;
    this.observeViewport();
  }

  // Observing delivers an initial entry, so a proxy gets its size once it listens, however late.
  observeViewport() {
    this.createResizeObserver(this.viewportSentinel!);
  }

  stopViewportWatch() {
    for (const name of VIEWPORT_SCROLL_EVENTS) {
      window.removeEventListener(name, this.viewportScrollHandler!);
    }
    this.viewportScrollHandler = undefined;
    this.resizeObserver.unobserve(this.viewportSentinel!);
    this.viewportSentinel!.remove();
    this.viewportSentinel = undefined;
  }

  createResizeObserver(element: Element) {
    // Lazily create the resize observer
    if (!this.resizeObserver) {
      this.resizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          this.handleResizeEvent(entry);
        }
      });
    }
    // Re-observing restarts the initial notification: a listener added later still gets a size.
    this.resizeObserver.unobserve(element);
    this.resizeObserver.observe(element);
  }

  removeResizeObserver(element: Element) {
    if (this.resizeObserver && !this.scrollProxies.has(element)) {
      this.resizeObserver.unobserve(element);
    }
  }

  handleIntersectionEvent(entry: IntersectionObserverEntry) {
    const target = entry.target;

    let event = new CustomEvent<IntersectionObserverEntry>("visible", {
      bubbles: false,
      detail: entry,
    });

    target.dispatchEvent(event);
  }

  createIntersectionObserver(element: Element) {
    /// Lazily create the intersection observer
    if (!this.intersectionObserver) {
      this.intersectionObserver = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          this.handleIntersectionEvent(entry);
        }
      });
    }
    this.intersectionObserver.observe(element);
  }

  removeIntersectionObserver(element: Element) {
    if (this.intersectionObserver) {
      this.intersectionObserver.unobserve(element);
    }
  }

  createListener(event_name: string, element: Element, bubbles: boolean) {
    const proxy = element.hasAttribute(SCROLL_PROXY_ATTRIBUTE);
    if (proxy) {
      this.registerScrollProxy(element);
    }
    if (event_name == "resize") {
      // A proxy's size is the sentinel's, delivered by `registerScrollProxy`.
      if (proxy) this.observeViewport();
      else this.createResizeObserver(element);
    } else if (event_name == "visible") {
      this.createIntersectionObserver(element);
    }

    if (bubbles) {
      let entry = this.global[event_name];
      if (entry === undefined) {
        entry = this.global[event_name] = { active: 0, callbacks: new Map() };
        this.delegate(this.root, event_name, entry);
        for (const shadow of this.shadowRoots) {
          this.delegate(shadow, event_name, entry);
        }
      }
      entry.active++;
    } else {
      const id = element.getAttribute("data-dioxus-id");
      if (!this.local[id]) {
        this.local[id] = {};
      }
      element.addEventListener(event_name, this.handler);
    }
  }

  // Listen for `name` on one root, on behalf of every element below it. An event that starts
  // inside a shadow root reaches every root on its way out, so only one of them handles it.
  delegate(node: EventTarget, name: string, entry: DelegatedListener) {
    const callback: EventListener = (event) => {
      if (this.claims(node, event)) this.handler(event);
    };
    entry.callbacks.set(node, callback);
    node.addEventListener(name, callback);
  }

  // Whether this root is the one that handles the event: the innermost root this interpreter
  // delegates to. The roots above it see a composed event again and leave it to that one, and a
  // root this interpreter does not delegate to (a foreign shadow root) leaves the event to the
  // next one out, which is how a bubbling listener behaved before any root was adopted.
  claims(node: EventTarget, event: Event): boolean {
    for (const entry of event.composedPath()) {
      const root = (entry as Node).getRootNode?.();
      if (root === node) return true;
      if (root instanceof ShadowRoot && this.shadowRoots.has(root)) return false;
    }
    return node === this.root;
  }

  // Take a shadow root into this interpreter's delegation, with every event name already
  // delegated. Called when a mount connects.
  adoptShadowRoot(shadow: ShadowRoot) {
    if (this.shadowRoots.has(shadow)) return;
    this.shadowRoots.add(shadow);
    for (const [name, entry] of Object.entries(this.global)) {
      this.delegate(shadow, name, entry);
    }
  }

  dropShadowRoot(shadow: ShadowRoot) {
    if (!this.shadowRoots.delete(shadow)) return;
    for (const [name, entry] of Object.entries(this.global)) {
      const callback = entry.callbacks.get(shadow);
      if (callback) {
        shadow.removeEventListener(name, callback);
        entry.callbacks.delete(shadow);
      }
    }
  }

  removeListener(element: Element, event_name: string, bubbles: boolean) {
    if (event_name == "resize") {
      this.removeResizeObserver(element);
    } else if (event_name == "visible") {
      this.removeIntersectionObserver(element);
    } else if (bubbles) {
      this.removeBubblingListener(event_name);
    } else {
      this.removeNonBubblingListener(element, event_name);
    }
  }

  removeBubblingListener(event_name: string) {
    const entry = this.global[event_name];
    entry.active--;
    if (entry.active === 0) {
      for (const [node, callback] of entry.callbacks) {
        node.removeEventListener(event_name, callback);
      }
      delete this.global[event_name];
    }
  }

  removeNonBubblingListener(element: Element, event_name: string) {
    const id = element.getAttribute("data-dioxus-id");
    delete this.local[id][event_name];
    if (Object.keys(this.local[id]).length === 0) {
      delete this.local[id];
    }
    element.removeEventListener(event_name, this.handler);
  }

  removeAllNonBubblingListeners(element: Element) {
    this.scrollProxies.delete(element);
    const id = element.getAttribute("data-dioxus-id");
    delete this.local[id];
  }

  getNode(id: NodeId): Node {
    return this.nodes[id];
  }

  // Bind an ElementId to a DOM node. Used by the Rust hydration cursor to
  // record the nodes it matches against the server-rendered DOM.
  setNode(id: NodeId, node: Node) {
    this.nodes[id] = node;
  }

  // Attach an event listener to a previously-bound node. Mirrors
  // `addTopEventListener`, but addresses the element by id rather than the
  // working stack, so the Rust hydration cursor can drive it directly.
  setNodeListener(id: NodeId, event_name: string, bubbles: boolean) {
    const node = this.nodes[id] as ListenerElement;
    if (node.listening) node.listening += 1;
    else node.listening = 1;
    node.setAttribute("data-dioxus-id", `${id}`);
    this.createListener(event_name, node, bubbles);
  }

  pushRoot(node: Node) {
    this.stack.push([node, null]);
  }

  pushId(id: NodeId) {
    this.stack.push([this.nodes[id], id]);
  }

  popId(id: NodeId) {
    const entry = this.stack.pop();
    if (!entry) throw new Error("popId: empty stack");
    this.nodes[id] = entry[0];
  }

  setId(id: NodeId) {
    const top = this.stack[this.stack.length - 1];
    if (!top) throw new Error("setId: empty stack");
    this.nodes[id] = top[0];
    top[1] = id;
  }

  currentTopId(): NodeId {
    const id = this.stack[this.stack.length - 1][1];
    if (id == null) throw new Error("currentTopId: top node has no ElementId");
    return id;
  }

  child(index: number) {
    const top = this.stack[this.stack.length - 1][0];
    // An owned mount walks its logical sequence, which interleaves the children it
    // projected into its light DOM with the ones it kept in its shadow root.
    const list = top instanceof Element ? logicalChildren.get(top) : undefined;
    const child = list ? list[index] : childContainer(top).childNodes[index];
    if (!child) throw new Error("child: index out of bounds");
    this.stack[this.stack.length - 1] = [child, null];
  }

  pop() {
    this.stack.pop();
  }

  createElementTop(tag: string, ns: string | null) {
    this.stack.push([
      ns ? document.createElementNS(ns, tag) :
        isBinding(tag) ? createMount(tag, this) : document.createElement(tag),
      null,
    ]);
  }

  createTextTop(text: string) {
    this.stack.push([document.createTextNode(text), null]);
  }

  cloneTop() {
    const node = this.stack[this.stack.length - 1][0];
    this.stack[this.stack.length - 1] = [this.cloneDeep(node), null];
  }

  // `cloneNode(true)` copies light children only, which would leave a cloned
  // shadow host with an empty shadow root (or none at all). Templates whose
  // subtree contains a shadow host are cloned by hand; others take the native
  // fast path.
  cloneDeep(node: Node): Node {
    if (
      !(node instanceof Element) ||
      !(mountOwners.has(node) || node.localName === styleTag ||
        node.querySelector(`[data-ct-mount], ${styleTag}`))
    ) {
      return node.cloneNode(true);
    }
    // A native clone inherits its source registry. Recreate a binding with a
    // fresh root so an enclosing template clone can supply its own registry.
    let copy: Element;
    if (isBinding(node.localName) && node instanceof HTMLElement) {
      copy = createMount(node.localName, this);
      for (const attr of Array.from(node.attributes)) {
        copy.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
      }
    } else {
      copy = node.cloneNode(false) as Element;
    }
    // An owned mount clones its logical children, each back into the container its slot
    // chooses: the copy projects the same content the source did.
    const sourceList = mountOwners.has(node)
      ? logicalChildren.get(node)
      : undefined;
    const children = sourceList ?? childContainer(node).childNodes;
    const owned = mountOwners.has(copy);
    for (const child of children) {
      const slotted =
        owned && child instanceof Element && child.getAttribute("slot") !== null;
      const into = owned
        ? slotted
          ? copy
          : copy.shadowRoot!
        : childContainer(copy);
      // Create the copy's list before appending a slotted clone, so the snapshot is
      // exactly the shadow clones so far and the light one joins as a new entry.
      const list =
        !owned || logicalChildren.has(copy)
          ? logicalChildren.get(copy)
          : slotted
            ? ensureLogicalChildren(copy)
            : undefined;
      const clone = this.cloneDeep(child);
      bindMounts(clone, into);
      into.appendChild(clone);
      list?.push(clone);
    }
    return copy;
  }

  appendChildrenToTop(many: number) {
    const parentIdx = this.stack.length - many - 1;
    // children of a shadow host live in its shadow root. Every other
    // insertion path (insertAfter/Before, replaceWith) takes `parentNode` of
    // an anchor, which is the ShadowRoot itself for nodes inside one.
    const parent = this.stack[parentIdx][0];
    const items = this.stack.splice(parentIdx + 1, many);
    if (!(parent instanceof Element) || !mountOwners.has(parent)) {
      this.applyChunk(items, childContainer(parent), null);
      return;
    }
    // Appending to an owned mount: each child goes to the container its slot
    // chooses, and the logical sequence records them in this order. A child that
    // already lives somewhere leaves its old entry behind first.
    for (const [node] of items) detachLogical(node);
    let list = logicalChildren.get(parent);
    if (!list && items.some(([node]) => node instanceof Element && node.hasAttribute("slot"))) {
      list = sequenceFor(parent, items);
    }
    for (const [node] of items) {
      const into = slotDestination(parent, node);
      if (scoped) bindMounts(node, into);
      into.appendChild(node);
      list?.push(node);
    }
  }

  replaceTopWith(many: number) {
    const targetIdx = this.stack.length - many - 1;
    const target = this.stack[targetIdx][0];
    const items = this.stack.splice(targetIdx + 1, many);
    this.stack.pop();
    const real = target as ListenerElement;
    if (real.listening) this.removeAllNonBubblingListeners(real);
    const host = ownedHostOf(target);
    if (!host) {
      const parent = target.parentNode as Node;
      const next = target.nextSibling;
      (target as ChildNode).remove();
      this.applyChunk(items, parent, next);
      return;
    }
    // The replacement takes the target's logical position even when it lands in the
    // other container: a placeholder in the root replaced by slotted content moves.
    for (const [node] of items) detachLogical(node);
    const list = sequenceFor(host, items);
    let at = list.indexOf(target);
    if (at === -1) at = list.length;
    else list.splice(at, 1);
    (target as ChildNode).remove();
    insertLogical(host, list, at, items);
  }

  insertAfterTop(many: number) {
    const anchorIdx = this.stack.length - many - 1;
    const anchor = this.stack[anchorIdx][0];
    const items = this.stack.splice(anchorIdx + 1, many);
    const host = ownedHostOf(anchor);
    if (host) {
      for (const [node] of items) detachLogical(node);
      const list = sequenceFor(host, items);
      const anchorAt = list.indexOf(anchor);
      insertLogical(host, list, anchorAt === -1 ? list.length : anchorAt + 1, items);
      return;
    }
    this.applyChunk(items, anchor.parentNode as Node, anchor.nextSibling);
  }

  insertBeforeTop(many: number) {
    const anchorIdx = this.stack.length - many - 1;
    const anchor = this.stack[anchorIdx][0];
    const items = this.stack.splice(anchorIdx + 1, many);
    const host = ownedHostOf(anchor);
    if (host) {
      for (const [node] of items) detachLogical(node);
      const list = sequenceFor(host, items);
      const anchorAt = list.indexOf(anchor);
      insertLogical(host, list, anchorAt === -1 ? list.length : anchorAt, items);
      return;
    }
    this.applyChunk(items, anchor.parentNode as Node, anchor);
  }

  setTextTop(text: string) {
    this.stack[this.stack.length - 1][0].textContent = text;
  }

  removeTop() {
    const targetEntry = this.stack.pop();
    if (!targetEntry) return;
    const node = targetEntry[0] as ListenerElement;
    if (node.listening) this.removeAllNonBubblingListeners(node);
    const host = ownedHostOf(node);
    const list = host ? logicalChildren.get(host) : undefined;
    const at = list ? list.indexOf(node) : -1;
    (node as ChildNode).remove();
    if (list && at !== -1) list.splice(at, 1);
  }

  // Re-project a child of an owned mount after its `slot` attribute changed. Its logical
  // position is unchanged: reassignment moves the same content between containers, it
  // does not reorder the mount.
  private reprojectSlot(node: Node) {
    const host = ownedHostOf(node);
    if (!host) return;
    const list = ensureLogicalChildren(host);
    const at = list.indexOf(node);
    if (at === -1) return;
    const into = slotDestination(host, node);
    if (node.parentNode === into) return;
    (node as ChildNode).remove();
    placeLogical(host, list, at, node, into);
  }

  setTopAttribute(field: string, value: string, ns: string | null) {
    const node = this.stack[this.stack.length - 1][0];
    this.setAttributeInner(node, field, value, ns);
    if (field === "slot" && !ns) this.reprojectSlot(node);
  }

  removeTopAttribute(field: string, ns: string | null) {
    const node = this.stack[this.stack.length - 1][0] as any;
    if (!ns) {
      switch (field) {
        case "value":
          node.value = "";
          node.removeAttribute("value");
          break;
        case "checked":
          node.checked = false;
          break;
        case "selected":
          node.selected = false;
          break;
        case "dangerous_inner_html":
          node.innerHTML = "";
          break;
        default:
          node.removeAttribute(field);
          break;
      }
    } else if (ns == "style") {
      node.style.removeProperty(field);
    } else {
      node.removeAttributeNS(ns, field);
    }
    // Dropping the assignment reprojects the child too: it returns to the mount's
    // shadow root, at the same logical position.
    if (field === "slot" && !ns) this.reprojectSlot(node);
  }

  addTopEventListener(event_name: string, bubbles: boolean) {
    const node = this.stack[this.stack.length - 1][0] as ListenerElement;
    const id = this.currentTopId();
    if (node.listening) node.listening += 1;
    else node.listening = 1;
    node.setAttribute("data-dioxus-id", `${id}`);
    this.createListener(event_name, node, bubbles);
  }

  addTopForeignEventListener(
    this: BaseInterpreter & Pick<import('./native').NativeInterpreter, 'sendSerializedEvent'>,
    event_name: string,
    bubbles: boolean,
  ) {
    const node = this.stack[this.stack.length - 1][0] as ListenerElement;
    const id = this.currentTopId();
    if (node.listening) node.listening += 1;
    else node.listening = 1;
    node.setAttribute("data-dioxus-id", `${id}`);

    if (event_name === "mounted") {
      (window as any).ipc.postMessage(
        this.sendSerializedEvent({
          name: event_name,
          element: id,
          data: null,
          bubbles,
        }),
      );
    } else {
      this.createListener(event_name, node, bubbles);
    }
  }

  removeTopEventListener(event_name: string, bubbles: boolean) {
    const node = this.stack[this.stack.length - 1][0] as ListenerElement;
    node.listening = (node.listening ?? 1) - 1;
    this.removeListener(node, event_name, bubbles);
    if (node.listening <= 0) {
      node.removeAttribute("data-dioxus-id");
    }
  }

  // Insert each node in `items` into `parent` before `cursorBefore`, appending
  // when `cursorBefore` is null. Insertion order is preserved.
  applyChunk(items: StackEntry[], parent: Node, cursorBefore: Node | null) {
    for (const [node] of items) {
      // Landing outside its old mount, the node retires that mount's entry.
      detachLogical(node);
      if (scoped) bindMounts(node, parent);
      parent.insertBefore(node, cursorBefore);
    }
  }

  setAttributeInner(
    node: Node,
    field: string,
    value: string,
    ns: string | null,
  ) {
    setAttributeInner(node as HTMLElement, field, value, ns ?? "");
    // Listeners and attributes of one element arrive in no fixed order: a proxy mark that comes
    // after its listeners moves them from the element's own scroll and size to the viewport's.
    if (
      field === SCROLL_PROXY_ATTRIBUTE &&
      !ns &&
      (node as ListenerElement).listening
    ) {
      this.registerScrollProxy(node as Element);
      this.resizeObserver?.unobserve(node as Element);
    }
  }
}
