import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';

/** Inspect exports without executing arbitrary host modules or starting its app. */
export async function installedPaseo(bundlePath?: string) {
  if (!bundlePath) {
    const indexPath = '/Applications/Paseo.app/Contents/Resources/app-dist/index.html';
    const html = await Bun.file(indexPath).text();
    const scripts = [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/g)]
      .map(match => match[1]!).filter(path => /^\/?_expo\/static\/js\/web\/index-[^/]+\.js$/.test(path));
    assert.equal(scripts.length, 1, `Expected one installed Paseo web entrypoint in ${indexPath}`);
    bundlePath = resolve(dirname(indexPath), scripts[0]!.replace(/^\//, ''));
  }
  const installed = (await Bun.file(bundlePath).text()).trimEnd();
  assert(installed.endsWith('__r(0);'), `Expected the installed Metro app entrypoint in ${bundlePath}`);
  const source = installed.slice(0, -'__r(0);'.length);
  const modules = source.split('\n__d(').flatMap(body => {
    const registration = /},(\d+),\[[\d,]*\]\);\s*$/.exec(body);
    return registration ? [{ id: Number(registration[1]), body }] : [];
  });
  const signatures = {
    validator: /\.validateButton\s*=/,
    theme: /\.StyleSheet\.configure\(\{themes:/,
    react: /react\.production\.js/,
    reactDOM: /react-dom-client\.production\.js/,
    view: /defineProperty\([^,]+,"View",.*createUnistylesElement/,
    menu: /defineProperty\([^,]+,"MenuRoot",.*defineProperty\([^,]+,"MenuSurface",/,
    tooltip: /\.Tooltip=function/,
    popover: /\.PluginPopoverSurface=function/,
    pillStyles: /defineProperty\([^,]+,"composerPillStyles",/,
  };
  const ids = Object.fromEntries(Object.entries(signatures).map(([name, signature]) => {
    const matches = modules.filter(module => signature.test(module.body));
    assert.equal(matches.length, 1, `Installed Paseo export ${name}: expected one module, found ${matches.length} in ${bundlePath}. Inspect the host API before updating this check.`);
    return [name, matches[0]!.id];
  })) as Record<keyof typeof signatures, number>;
  return { source, ids, bundlePath };
}
