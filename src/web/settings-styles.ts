/** Standalone Settings shares Folio's palette and interface scale. */
export const settingsStyles = `
.tether-folio>.top,.tether-folio>.folio-scroll{display:none!important}
html{height:auto;overflow:auto}body{height:auto;overflow:visible}
.tether-folio{overscroll-behavior:auto;display:block;height:auto;min-height:100dvh;overflow:visible;padding:28px 24px;max-width:calc(760px * var(--wm-ui-scale));font-size:calc(14px * var(--wm-ui-scale));line-height:1.5}
:is(#settings-dialog,[data-folio-id="settings-dialog"]){position:static;transform:none;width:100%;max-height:none;display:block;box-shadow:none;border:0;background:transparent;padding:0;font-size:inherit;color:var(--text);overflow:visible}
:is(#settings-title,[data-folio-id="settings-title"]){font-size:1.8em;letter-spacing:-.03em;margin:0 0 1.25em}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) h3{font-size:1.15em;margin:0 0 1em;font-weight:600}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) h4{font-size:1em;margin:0 0 .6em;font-weight:600}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) p{margin:0 0 1em}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) .settings-hint{color:var(--muted);font-size:.9em;margin:.3em 0 1em}
.settings-section{padding:1.5em;background:var(--panel);border:1px solid var(--line);border-radius:12px;margin-bottom:1em}
:where(:is(#settings-dialog,[data-folio-id="settings-dialog"])) label{display:block;font-weight:500}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) input,:is(#settings-dialog,[data-folio-id="settings-dialog"]) select,:is(#settings-dialog,[data-folio-id="settings-dialog"]) textarea{font:inherit;color:var(--text);accent-color:var(--accent)}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) input:not([type=range]):not([type=checkbox]),:is(#settings-dialog,[data-folio-id="settings-dialog"]) select,:is(#settings-dialog,[data-folio-id="settings-dialog"]) textarea{background:var(--bg);border:1px solid var(--line);border-radius:7px;padding:.65em .8em;max-width:100%;min-width:0}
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

:is(#settings-dialog,[data-folio-id="settings-dialog"]) :is(input,select,textarea,a,summary):focus-visible{outline:2px solid var(--accent);outline-offset:3px}
.settings-actions{display:flex;align-items:center;flex-wrap:wrap;gap:.6em;margin:1em 0 0}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) .dialog-actions{display:flex;align-items:center;flex-wrap:wrap;gap:.6em;margin:1em 0 0}
:is(#settings-feedback,[data-folio-id="settings-feedback"]){margin-right:auto;color:var(--muted);font-size:.9em}
:is(#fly-settings,[data-folio-id="fly-settings"]){margin-top:2.5em;padding-top:2em;border-top:1px solid var(--line)}
.fly-setup-page :is(#general-settings,[data-folio-id="general-settings"]),.fly-setup-page :is(#settings-title,[data-folio-id="settings-title"]){display:none}
.fly-setup-page>.setup-back{display:none}
.fly-setup-page :is(#fly-settings,[data-folio-id="fly-settings"]){margin:0;padding:0;border:0}
:is(#settings-dialog,[data-folio-id="settings-dialog"]) .setup-back{display:inline-block;margin-bottom:1.5em;font-size:.9em}
:is(#fly-settings,[data-folio-id="fly-settings"]) .setup-help{border:0;padding-top:0}
:is(#fly-settings,[data-folio-id="fly-settings"]) .hub-picker{position:relative;padding:0;border:1px solid var(--line);border-radius:7px;background:var(--bg);margin:.5em 0 1em}
:is(#fly-settings,[data-folio-id="fly-settings"]) .hub-picker>summary{padding:.65em .8em;margin:0}
:is(#fly-settings,[data-folio-id="fly-settings"]) .hub-options{position:absolute;top:100%;left:0;right:0;z-index:10}

:is(#fly-settings,[data-folio-id="fly-settings"]) .settings-actions{margin-bottom:1em}
:is(#fly-settings,[data-folio-id="fly-settings"]) a{color:var(--accent);overflow-wrap:anywhere}
:is(#fly-settings,[data-folio-id="fly-settings"]) details{border-top:1px solid var(--line);padding:1em 0}
:is(#fly-settings,[data-folio-id="fly-settings"]) summary{cursor:pointer;font-weight:500;padding:.3em 0}
:is(#fly-settings,[data-folio-id="fly-settings"]) details[open]>summary{margin-bottom:1em}
:is(#fly-settings,[data-folio-id="fly-settings"]) .settings-section details:last-child{padding-bottom:0}
:is(#fly-settings,[data-folio-id="fly-settings"]) .settings-section{margin-top:1em}
:is(#fly-settings,[data-folio-id="fly-settings"]) select,:is(#fly-settings,[data-folio-id="fly-settings"]) textarea{display:block;width:100%;margin:.5em 0 1em}
:is(#fly-settings,[data-folio-id="fly-settings"]) form{margin-top:1em}
:is(#fly-settings,[data-folio-id="fly-settings"]) textarea{resize:vertical;line-height:1.5}
:is(#fly-settings,[data-folio-id="fly-settings"]) .machine-preview{font: .85em/1.5 ui-monospace,monospace;overflow-wrap:anywhere;color:var(--muted);margin:1em 0}
:is(#fly-settings,[data-folio-id="fly-settings"]) .machine-table{width:100%;border-collapse:collapse;font-size:.9em}
:is(#fly-settings,[data-folio-id="fly-settings"]) .machine-table :is(th,td){text-align:left;padding:.65em .5em;border-bottom:1px solid var(--line);overflow-wrap:anywhere}
:is(#fly-settings,[data-folio-id="fly-settings"]) .machine-table th{font-weight:500}
:is(#fly-settings,[data-folio-id="fly-settings"]) .machine-table thead{color:var(--muted);font-size:.9em}
:is(#fly-settings,[data-folio-id="fly-settings"]) .machine-table :is(th,td):first-child{padding-left:0}
:is(#fly-settings,[data-folio-id="fly-settings"]) .machine-table :is(th,td):last-child{padding-right:0;width:1%;white-space:nowrap}
:is(#fly-settings,[data-folio-id="fly-settings"]) .machine-table button{min-height:34px;padding:.35em .65em;white-space:nowrap;overflow-wrap:normal}
:is(#fly-settings,[data-folio-id="fly-settings"]) .client-row{display:flex;flex-wrap:wrap;align-items:center;gap:.7em;margin:1em 0}
:is(#fly-settings,[data-folio-id="fly-settings"]) .client-row>span{flex:1;min-width:12em;overflow-wrap:anywhere}
:is(#fly-settings,[data-folio-id="fly-settings"]) .client-row>select{flex-basis:100%}
:is(#fly-feedback,[data-folio-id="fly-feedback"]){position:sticky;bottom:1em;margin-top:1em}
:is(#fly-feedback,[data-folio-id="fly-feedback"]):empty{display:none}
.settings-confirm{max-width:min(32em,calc(100% - 2em))}

@media(max-width:480px){.tether-folio{padding:20px 12px}.settings-section{padding:1em}:is(#settings-dialog,[data-folio-id="settings-dialog"]) .dialog-actions>button{flex:1}:is(#settings-feedback,[data-folio-id="settings-feedback"]){flex-basis:100%}}
`;
