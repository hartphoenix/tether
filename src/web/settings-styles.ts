/** Standalone Settings sizes itself with the dialog's pinned interface scale. */
export const settingsStyles = `
.tether-folio>.top,.tether-folio>.folio-scroll{display:none!important}
html{height:auto;overflow:auto}body{height:auto;overflow:visible}
.tether-folio{overscroll-behavior:auto;display:block;height:auto;min-height:100dvh;overflow:visible;padding:0;max-width:none;line-height:1.5}
:is(#settings-dialog,[data-folio-id="settings-dialog"]){position:static;transform:none;width:100%;max-width:calc(760px * var(--wm-ui-scale));margin-inline:auto;max-height:none;display:block;box-shadow:none;border:0;background:transparent;padding:28px 24px;font-size:calc(14px * var(--wm-ui-scale));color:var(--text);overflow:visible}
:is(#settings-title,[data-folio-id="settings-title"]){font-size:1.8em;letter-spacing:-.03em;margin:0 0 1.25em}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) h3{font-size:1.15em;margin:0 0 1em;font-weight:600}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) h4{font-size:1em;margin:0 0 .6em;font-weight:600}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) p{margin:0 0 1em}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) .settings-hint{color:var(--muted);font-size:.9em;margin:.3em 0 1em}
.settings-section{padding:1.5em;margin-bottom:1em}
:where(:is(#settings-dialog,[data-folio-id="settings-dialog"])) label{display:block;font-weight:500}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) label>input:not([type=checkbox]){display:block;width:100%;margin-top:.4em}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) label:has(input[type=checkbox]){display:flex;align-items:flex-start;gap:.65em;font-weight:400;margin:1em 0}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) input[type=checkbox]{order:-1;flex:0 0 auto;width:1.15em;height:1.15em;margin:.2em 0}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) .scale-row{margin:.5em 0 1.3em;gap:1em;flex-wrap:nowrap}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) .scale-row:last-child{margin-bottom:0}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) input[type=range]{min-height:36px;min-width:0;width:100%;margin:0}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) output{font-variant-numeric:tabular-nums;text-align:right;min-width:4em;color:var(--muted)}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) .settings-row{flex-wrap:wrap;margin-top:.5em}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) .settings-row select{flex:1}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) .settings-row input{width:6em}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) button{min-height:40px;white-space:normal}

.settings-actions{display:flex;align-items:center;flex-wrap:wrap;gap:.6em;margin:1em 0 0}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) .dialog-actions{display:flex;align-items:center;flex-wrap:wrap;gap:.6em;margin:1em 0 0}
:is(#settings-feedback,[data-folio-id="settings-feedback"]){margin-right:auto;color:var(--muted);font-size:.9em}

.settings-confirm{max-width:min(32em,calc(100% - 2em))}

@media(max-width:480px){:is(#settings-dialog,[data-folio-id="settings-dialog"]){padding:20px 12px}.settings-section{padding:1em}:is(#settings-dialog,[data-folio-id="settings-dialog"]) .dialog-actions>button{flex:1}:is(#settings-feedback,[data-folio-id="settings-feedback"]){flex-basis:100%}}
`;
