// React's rules of hooks for the desktop and admin apps' src/, tests included.
// Each app's eslint.config.js adds this object.
//
// Both rules are errors, so `pnpm lint` and CI refuse a new breach:
//
// - `rules-of-hooks`: a hook called in a condition, a loop or a callback.
// - `exhaustive-deps`: a value an effect, a memo or a callback reads and does
//   not list, so it can keep working with an old one.
//
// A value an effect needs but must not run again for (the translation function
// in a failure sentence, the query when only the filter changed) is read through
// `useEffectEvent`. A line the rule is wrong about carries
// `// eslint-disable-next-line react-hooks/exhaustive-deps -- <the reason>`.
//
// The rules come from eslint-plugin-react-x, registered under the name the React
// team's own plugin uses, so each rule and each excuse reads as React's
// documentation writes it. That plugin reports the same places here, but brings
// Babel's whole tree into the install, with a package whose licence
// scripts/npm-license-policy.json does not allow. Only these two rules are on.

import reactX from 'eslint-plugin-react-x';

/** @type {import('eslint').Linter.Config} */
export const reactHooksConfig = {
  name: 'voxium/react-hooks',
  files: ['src/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}'],
  plugins: { 'react-hooks': reactX },
  rules: {
    'react-hooks/rules-of-hooks': 'error',
    'react-hooks/exhaustive-deps': 'error',
  },
};
