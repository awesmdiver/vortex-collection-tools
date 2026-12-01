'use strict';
// What a failed mod in Update Collection says when its file is missing and Nexus could normally supply it: the
// message that fits the person's setup (approved 2026-11-28, design/mockup-failed-mod-setup-words.html).
// One list for both sides: the server picks the setup and sends the ONE-mod text, plain, one paragraph per line
// (lib/update-collection-v2-runner.js); the page adds the paragraphs and the bold, and uses the SEVERAL-mods text where
// a reason shared by two or more mods is said once above their list. **x** marks bold.
//
//   off         A  a key is saved, not known to be non-Premium, the setting is off
//   noKey       B  no Nexus API key is saved (whatever the setting says)
//   notPremium  C  the account is not Premium (whatever the setting says)
//   notFound    D  Premium and the setting on, still not found, no more exact reason
//   unknown     E  the setting is on and the account has never been checked

const UCV2_MISSING_FILE_WORDS = {
  off: {
    one: [
      "This mod's file was not found in your Vortex downloads folder. Automatic downloads are turned off.",
      'Turn on **Download missing archives automatically** in **Settings**, or download the file into your Vortex downloads folder yourself. Then press **Retry**.',
    ],
    many: [
      'The files for these mods were not found in your Vortex downloads folder. Automatic downloads are turned off.',
      'Turn on **Download missing archives automatically** in **Settings**, or download the files into your Vortex downloads folder yourself. Then press **Retry** for each mod.',
    ],
  },
  noKey: {
    one: [
      "This mod's file was not found in your Vortex downloads folder. No Nexus API key is saved for automatic downloads.",
      'Download the file into your Vortex downloads folder yourself. Then press **Retry**.',
      'If you have Nexus Premium, open **Settings**. Add your Nexus API key and turn on **Download missing archives automatically**. Then press **Retry**.',
    ],
    many: [
      'The files for these mods were not found in your Vortex downloads folder. No Nexus API key is saved for automatic downloads.',
      'Download the files into your Vortex downloads folder yourself. Then press **Retry** for each mod.',
      'If you have Nexus Premium, open **Settings**. Add your Nexus API key and turn on **Download missing archives automatically**. Then press **Retry** for each mod.',
    ],
  },
  notPremium: {
    one: [
      "This mod's file was not found in your Vortex downloads folder. Your saved Nexus account is not Premium. Automatic downloads need a Nexus Premium account.",
      'Download the file into your Vortex downloads folder yourself. Then press **Retry**.',
    ],
    many: [
      'The files for these mods were not found in your Vortex downloads folder. Your saved Nexus account is not Premium. Automatic downloads need a Nexus Premium account.',
      'Download the files into your Vortex downloads folder yourself. Then press **Retry** for each mod.',
    ],
  },
  notFound: {
    one: [
      "This mod's file was not found in your Vortex downloads folder. It could not be downloaded automatically.",
      'Press **Retry** to try the automatic download again.',
      'If that does not work, download the file into your Vortex downloads folder yourself. Then press **Retry**.',
    ],
    many: [
      'The files for these mods were not found in your Vortex downloads folder. They could not be downloaded automatically.',
      'Press **Retry** for each mod to try the automatic downloads again.',
      'If that does not work, download the files into your Vortex downloads folder yourself. Then press **Retry** for each mod.',
    ],
  },
  unknown: {
    one: [
      "This mod's file was not found in your Vortex downloads folder. The tool cannot tell yet if automatic downloads are available for your setup.",
      'Download the file into your Vortex downloads folder yourself. Then press **Retry**.',
      'If you have Nexus Premium, open **Settings**. Make sure your Nexus API key is saved and **Download missing archives automatically** is turned on. Then press **Retry**.',
    ],
    many: [
      'The files for these mods were not found in your Vortex downloads folder. The tool cannot tell yet if automatic downloads are available for your setup.',
      'Download the files into your Vortex downloads folder yourself. Then press **Retry** for each mod.',
      'If you have Nexus Premium, open **Settings**. Make sure your Nexus API key is saved and **Download missing archives automatically** is turned on. Then press **Retry** for each mod.',
    ],
  },
};

// The plain one-mod text, as the server sends it and as a log shows it.
function ucv2MissingFileText(setup) {
  return UCV2_MISSING_FILE_WORDS[setup].one.join('\n').split('**').join('');
}

// { one, many } paragraphs for a reason the server sent, or null when it is not one of these.
function ucv2SetupReasonFor(message) {
  const setup = Object.keys(UCV2_MISSING_FILE_WORDS).find((k) => ucv2MissingFileText(k) === message);
  return setup ? UCV2_MISSING_FILE_WORDS[setup] : null;
}

// Dual-context, like update-collection-v2-problem-grouping.js: page globals in the browser, require()-able in Node.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { UCV2_MISSING_FILE_WORDS, ucv2MissingFileText, ucv2SetupReasonFor };
}
