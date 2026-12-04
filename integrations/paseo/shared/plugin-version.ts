/**
 * Set by the plugin's CLI runner on its calls, never in agent sessions. Commands whose contract to the
 * plugin changed refuse a call without it, so an older plugin tells the user to reload. A later break raises it.
 */
export const PASEO_PLUGIN_ENV = "TETHER_PASEO_PLUGIN";
export const PASEO_PLUGIN_VERSION = "2";
/** The CLI's refusal of an older plugin; the plugin's runner shows it as it is, unlike other CLI messages. */
export const PASEO_PLUGIN_RELOAD = "Reload the Tether plugin in Paseo; it is older than this Tether.";
