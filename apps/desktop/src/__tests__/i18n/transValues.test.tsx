import { describe, it, expect, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Trans } from 'react-i18next';
import i18n, { SUPPORTED_LANGUAGES } from '../../i18n';

// Three sentences place a name a person chose (a role's, a space's, an e-mail
// address) inside a translation through <Trans values>. This renders them with
// the real react-i18next and the app's real i18n instance, in every language,
// and reads the DOM: the name is shown as it was written, inside the one
// emphasised element, whatever it contains. A name is text, never markup,
// never a placeholder and never an entity.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The three call sites: key, the variable its translation names, and the
 *  children the component gives (index 1 is the emphasised element). */
const SENTENCES = [
  { key: 'roles.deleteRoleQuestion', variable: 'name' },
  { key: 'serverSettings.general.typeToConfirm', variable: 'name' },
  { key: 'auth.emailPending.description', variable: 'email' },
] as const;

const NAMES = [
  'Moderators',
  'Tom & Jerry',
  '<1>inside</1>',
  '<b>bold</b> <img src=x onerror=alert(1)>',
  '{{name}} {{email}} {{other}}',
  '$t(roles.deleteRole)',
  'a &lt; b &amp; c &#169; &nbsp;',
  'user+tag@example.test',
  '17/12/2025 "quoted" \'single\'',
];

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function render(key: string, variable: string, value: string): HTMLDivElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(
      <p>
        <Trans i18nKey={key} values={{ [variable]: value }}>
          before <span data-testid="name">{`{{${variable}}}`}</span> after
        </Trans>
      </p>,
    );
  });
  return host;
}

/** The sentence a reader should see: the stored translation with its one
 *  numbered element opened up and the value put in the variable's place. */
function expectedText(language: string, key: string, variable: string, value: string): string {
  const stored = i18n.getResource(language, 'translation', key) as unknown;
  if (typeof stored !== 'string') throw new Error(`${language}: ${key} is not a string`);
  return stored.replace('<1>', '').replace('</1>', '').replace(`{{${variable}}}`, () => value);
}

afterEach(async () => {
  act(() => { root?.unmount(); });
  host?.remove();
  root = null;
  host = null;
  await act(async () => { await i18n.changeLanguage('en'); });
});

describe('a name placed in a translation by <Trans values>', () => {
  it('every language holds the three sentences with one numbered element around the variable, and no entity', () => {
    for (const { code } of SUPPORTED_LANGUAGES) {
      for (const { key, variable } of SENTENCES) {
        const stored = i18n.getResource(code, 'translation', key) as unknown;
        expect(typeof stored, `${code} ${key}`).toBe('string');
        expect(stored as string, `${code} ${key}`).toContain(`<1>{{${variable}}}</1>`);
        // <Trans> decodes an entity it finds in a translation: none is written there
        expect(stored as string, `${code} ${key}`).not.toMatch(/&(#\d+|#x[0-9a-f]+|[a-z]+);/i);
      }
    }
  });

  for (const { key, variable } of SENTENCES) {
    for (const value of NAMES) {
      it(`${key}: shows ${JSON.stringify(value)} as written, in every language`, async () => {
        for (const { code } of SUPPORTED_LANGUAGES) {
          await act(async () => { await i18n.changeLanguage(code); });
          const container = render(key, variable, value);
          const names = container.querySelectorAll('[data-testid="name"]');
          expect(names.length, code).toBe(1);
          expect(names[0].textContent, code).toBe(value);
          // The emphasised element holds text only: nothing of the value became an element
          expect(names[0].children.length, code).toBe(0);
          expect(container.querySelectorAll('p > *').length, code).toBe(1);
          expect(container.textContent, code).toBe(expectedText(code, key, variable, value));
          act(() => { root?.unmount(); });
          container.remove();
          root = null;
          host = null;
        }
      });
    }
  }

  it('a sentence on screen follows a change of language by itself', async () => {
    const container = render('roles.deleteRoleQuestion', 'name', 'Moderators');
    expect(container.textContent).toBe(expectedText('en', 'roles.deleteRoleQuestion', 'name', 'Moderators'));
    await act(async () => { await i18n.changeLanguage('fr'); });
    expect(container.textContent).toBe(expectedText('fr', 'roles.deleteRoleQuestion', 'name', 'Moderators'));
  });
});
