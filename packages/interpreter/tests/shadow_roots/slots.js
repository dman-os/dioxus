// Exercise the mutation protocol, not a hand-built DOM: Dioxus template paths and
// anchors name one child sequence even when HTML assigns it to two different trees.
export function checkSlots(it, seen, check) {
  const push = (tag, id, attrs = {}) => {
    it.createElementTop(tag); it.setId(id);
    for (const [name, value] of Object.entries(attrs)) it.setTopAttribute(name, value, null);
  };
  const get = id => it.getNode(id);
  customElements.define('demo-slot-frame', class extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({mode: 'open'}).innerHTML = '<slot name="action"></slot><slot></slot>';
    }
  });
  push('demo-slot-frame', 60); push('button', 61, {slot:'action'}); push('input', 62);
  it.appendChildrenToTop(2); it.appendChildrenToTop(1);
  check('conventional component keeps native named and implicit default slots',
    get(61).assignedSlot === get(60).shadowRoot.firstChild && get(62).assignedSlot === get(60).shadowRoot.lastChild);

  it.pushId(1); // supplier (a mount with its own root)
  push('ct-frame-abcdef01', 63);
  push('slot', 64, {name:'action'}); push('strong', 65); it.createTextTop('fallback');
  it.appendChildrenToTop(1); it.appendChildrenToTop(1);
  push('button', 66, {slot:'action'}); it.addTopEventListener('click', true); it.addTopEventListener('change', true);
  push('slot', 67); push('input', 68, {slot:''});
  it.appendChildrenToTop(4); it.appendChildrenToTop(1); it.pop();
  const frame = get(63), action = get(64), button = get(66), main = get(67), field = get(68);
  const at = index => { it.pushId(63); it.child(index); const node = it.stack.at(-1)[0]; it.pop(); return node; };
  check('named assignment excludes fallback', button.parentNode === frame && action.assignedElements()[0] === button && !get(65).getClientRects().length);
  check('explicit default assignment does not project private siblings', field.assignedSlot === main && frame.shadowRoot.children.length === 2 && frame.children.length === 2);
  check('child(index) sees one mixed template', [action,button,main,field].every((n,i)=>at(i)===n));
  it.pushId(63); it.cloneTop(); const clone = it.stack.at(-1)[0]; it.pop();
  check('cloned template assigns cloned controls to cloned slots', clone.children.length === 2 && clone.firstChild.assignedSlot === clone.shadowRoot.firstElementChild && clone.lastChild.assignedSlot === clone.shadowRoot.lastElementChild);
  button.focus();
  check('focus stays in supplier tree', get(1).shadowRoot.activeElement === button && !frame.shadowRoot.activeElement);
  function deliveredOnce() {
    const start = seen.length;
    button.click(); button.dispatchEvent(new Event('change',{bubbles:true}));
    return seen.slice(start).join() === 'click:66,change:66';
  }
  check('supplier receives slotted click and change once', deliveredOnce());
  it.pushId(66); it.setTopAttribute('slot','',null); it.pop();
  check('reassignment shows fallback and preserves focus', get(65).getClientRects().length > 0 && main.assignedElements()[0] === button && get(1).shadowRoot.activeElement === button);
  it.pushId(66); it.removeTopAttribute('slot',null); it.pop();
  check('removing slot returns control to its logical position', button.parentNode === frame.shadowRoot && button.previousElementSibling === action && button.nextElementSibling === main);
  it.pushId(66); it.setTopAttribute('slot','action',null); it.pop();
  frame.remove(); get(1).shadowRoot.append(frame);
  check('reconnected slot retains assignment and dispatches once', button.assignedSlot === action && deliveredOnce());
  it.pushId(67); it.createTextTop(''); it.setId(69); it.insertBeforeTop(1); it.pop();
  it.pushId(69); push('b',70,{slot:'action'}); it.replaceTopWith(1);
  check('shadow placeholder replaced by light node', get(70).assignedSlot === action && get(70).nextSibling === field && at(2) === get(70));
  it.pushId(66); it.pushId(70); it.insertBeforeTop(1); it.pop();
  check('reordering slotted child updates assigned and logical order', action.assignedElements()[0] === get(70) && at(1) === get(70));
  it.pushId(70); it.removeTop();
  check('removing projected child also retires logical position', at(1) === button && action.assignedElements().length === 1);
  // Moving an existing slotted node between hosts must retire the old marker,
  // including when the new parent is a conventional component, not a binding.
  it.pushId(60); it.pushId(66); it.appendChildrenToTop(1); it.pop();
  check('reparenting releases old slot and walk position', button.parentNode === get(60) &&
    action.assignedElements().length === 0 && at(1) === main);
  it.pushId(68); it.pushId(66); it.insertAfterTop(1); it.pop();
  check('move back after a light anchor', button.assignedSlot === action && at(3) === button && field.nextSibling === button);
  it.pushId(63); it.removeTop(); it.pushId(60); it.removeTop();
}
