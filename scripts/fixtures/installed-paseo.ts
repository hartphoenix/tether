import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';

/** Inspect exports without executing arbitrary host modules or starting its app. */
export async function installedPaseo(bundlePath?: string) {
  // From Paseo 0.20 the web entry is split: Metro's runtime, a common chunk, then the app. Read them in order.
  const paths: string[] = [];
  if (!bundlePath) {
    const indexPath = '/Applications/Paseo.app/Contents/Resources/app-dist/index.html';
    const html = await Bun.file(indexPath).text();
    const scripts = [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/g)]
      .map(match => match[1]!).filter(path => /^\/?_expo\/static\/js\/web\/[^/]+\.js$/.test(path));
    assert.equal(scripts.filter(path => /\/index-[^/]+\.js$/.test(path)).length, 1, `Expected one installed Paseo web entrypoint in ${indexPath}`);
    paths.push(...scripts.map(path => resolve(dirname(indexPath), path.replace(/^\//, ''))));
    bundlePath = paths.at(-1)!;
  } else paths.push(bundlePath);
  const installed = (await Promise.all(paths.map(path => Bun.file(path).text()))).join('\n').trimEnd();
  // The entry ends by running the app (`__r(0)`, after its setup modules from 0.20); the checks run only what they pick.
  const ending = /(?:\n__r\(\d+\);)+$/.exec(installed);
  assert(ending && ending[0].endsWith('__r(0);'), `Expected the installed Metro app entrypoint in ${bundlePath}`);
  const source = installed.slice(0, -ending[0].length);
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
    // `composerPillStyles` before Paseo 0.22.
    pillStyles: /defineProperty\([^,]+,"(?:composerPillStyles|pillStyles)",/,
  };
  const ids = Object.fromEntries(Object.entries(signatures).map(([name, signature]) => {
    const matches = modules.filter(module => signature.test(module.body));
    assert.equal(matches.length, 1, `Installed Paseo export ${name}: expected one module, found ${matches.length} in ${bundlePath}. Inspect the host API before updating this check.`);
    return [name, matches[0]!.id];
  })) as Record<keyof typeof signatures, number>;
  // From Paseo 0.20, menus and popovers need the app's action registry above them; earlier hosts have none.
  const actions = modules.filter(module => /defineProperty\([^,]+,"ActionRegistryProvider",/.test(module.body));
  assert(actions.length <= 1, `Installed Paseo export actions: expected at most one module, found ${actions.length}`);
  return { source, ids: { ...ids, actions: actions[0]?.id }, bundlePath };
}
