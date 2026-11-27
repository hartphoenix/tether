import { bindSubmitShortcut } from './submit-shortcut';
import { pasteTextInput } from './text-paste';

/** Shared reader/chat comment form. Owners supply persistence and placement. */
export function createCommentWindow(options: {
  body?: string;
  editing?: boolean;
  allowEmpty?: boolean;
  /** The submit button's label, when it does more than save a comment. */
  submitLabel?: string;
  /** Keep the submit button disabled while the text is blank. */
  requireText?: boolean;
  /** Save edits typed during an in-flight save before considering it complete. */
  drainChanges?: boolean;
  onSave(body: string): void | Promise<void>;
  onDelete?: () => void | Promise<void>;
  onClose(): void;
  onSaved?: (body: string) => void;
}) {
  const node = document.createElement('section');
  node.className = 'tether-comment-surface';
  node.setAttribute('role', 'dialog');
  node.setAttribute('aria-label', options.editing ? 'Edit comment' : 'Comment');
  const form = document.createElement('form');
  const field = document.createElement('textarea');
  field.rows = 3; field.defaultValue = options.body ?? ''; field.placeholder = 'Comment...';
  field.setAttribute('aria-label', 'Comment');
  field.addEventListener('paste', pasteTextInput);
  const error = document.createElement('p');
  error.className = 'tether-comment-error'; error.setAttribute('role', 'status'); error.hidden = true;
  const actions = document.createElement('div'); actions.className = 'tether-comment-actions';
  const button = (label: string, classes = '') => {
    const value = document.createElement('button'); value.type = 'button';
    value.className = `tether-button ${classes}`.trim(); value.textContent = label;
    return value;
  };
  const cancel = button('Cancel'), submit = button(options.submitLabel ?? (options.editing ? 'Save' : 'Comment'), 'primary');
  submit.type = 'submit'; actions.append(cancel, submit);
  const remove = options.editing && options.onDelete ? button('Delete', 'danger') : undefined;
  if (remove) actions.prepend(remove);
  form.append(field, error, actions); node.append(form);
  let pending: Promise<void> | undefined, locked = false;
  const controls = () => {
    field.readOnly = locked;
    submit.disabled = !!pending || locked || !!options.requireText && !field.value.trim();
    if (remove) { remove.hidden = locked; remove.disabled = !!pending || locked; }
    cancel.disabled = !!pending;
    for (const value of actions.querySelectorAll('button')) value.setAttribute('aria-busy', String(!!pending));
  };
  const showError = (reason: unknown) => {
    error.textContent = reason instanceof Error ? reason.message : 'Comment could not be saved.';
    error.hidden = false;
  };
  const run = (operation: () => void | Promise<void>, committed: () => void): Promise<void> => {
    if (pending) return pending;
    if (locked) return Promise.resolve();
    error.hidden = true;
    const execute = async () => { await operation(); };
    pending = execute().then(committed).catch(reason => { showError(reason); throw reason; }).finally(() => { pending = undefined; controls(); });
    controls(); return pending;
  };
  const save = () => {
    let body = field.value;
    return run(async () => {
      do {
        body = field.value;
        if (!options.allowEmpty && !body.trim()) throw new Error('A comment cannot be empty.');
        await options.onSave(body);
      } while (options.drainChanges && node.isConnected && !locked && field.value !== body);
    }, () => options.onSaved ? options.onSaved(body) : options.onClose());
  };
  cancel.onclick = options.onClose;
  if (remove) remove.onclick = () => { void run(options.onDelete!, options.onClose).catch(() => {}); };
  form.onsubmit = event => { event.preventDefault(); void save().catch(() => {}); };
  bindSubmitShortcut(field, submit, !options.editing);
  if (options.requireText) { field.addEventListener('input', controls); controls(); }
  return { node, form, field, error, save, setReadOnly(value: boolean, message = '') {
    if (locked === value) return;
    locked = value; controls();
    if (value && message) { error.textContent = message; error.hidden = false; }
    else if (!value) error.hidden = true;
  } };
}
