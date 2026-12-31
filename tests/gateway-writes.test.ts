import { describe, expect, it } from 'vitest';
import { mayWriteTo } from '../src/gateway-clients.js';
import { previewText, samePreview } from '../src/gateway-writes.js';

/** What mcp-twake-mail asks before a reply, with this text. */
const question = (body: string, ref = 'a1b2c3') =>
  `Twake Mail: Send a reply\nFrom: Jane DOE <jdoe@example.com>\nTo: Bob DURAND <bob@example.com>, Alice MARTIN <alice@example.com>\nSubject: Re: Budget\nText: ${body}\n\nRef. ${ref} · Accept to do it now, refuse to cancel.`;

const LONG = `Hello Bob,\n\n${'The budget is confirmed. '.repeat(10)}\n\nJane`;

describe('previewText', () => {
  it('leaves out the last line, whose reference is new each time', () => {
    const one = previewText(question('It is confirmed.'), { body: 'It is confirmed.' });
    expect(one).toBe('Twake Mail: Send a reply\nFrom: Jane DOE <jdoe@example.com>\nTo: Bob DURAND <bob@example.com>, Alice MARTIN <alice@example.com>\nSubject: Re: Budget\nText: It is confirmed.');
    expect(previewText(question('It is confirmed.', 'ffffff'), { body: 'It is confirmed.' })).toBe(one);
    // in French, as the servers write it
    expect(previewText('Twake Mail : Envoyer une réponse\n\nRéf. a1b2c3 · Acceptez pour le faire maintenant, refusez pour annuler.', {})).toBe('Twake Mail : Envoyer une réponse');
  });

  it('names a long text instead of repeating it, whatever its line ends', () => {
    expect(previewText(question(LONG), { body: LONG.replaceAll('\n', '\r\n') })).toMatch(/Subject: Re: Budget\nText: \[body, as in this call\]$/);
  });

  it('names a long text that the server cuts, and keeps the count of what the call does not have', () => {
    const body = Array.from({ length: 200 }, (_, i) => `Line ${i} of the budget is confirmed.`).join('\n');
    // as mcp-twake-mail shows it
    const cut = (text: string) => question(`${text.slice(0, 3000)}… (+${text.length - 3000})`);
    expect(previewText(cut(body), { body })).toMatch(/\nText: \[body, as in this call\]$/);
    // the server adds a signature, out of sight
    expect(previewText(cut(`${body}\n-- \nJane`), { body })).toMatch(/\nText: \[body, as in this call\]… \(\+9\)$/);
    // another text that begins the same is not the one of the call
    const other = previewText(cut(`${body.slice(0, 2000)} It is not.`), { body });
    expect(other).not.toContain('as in this call');
    expect(other).toContain('It is not.');
  });

  it('replaces half an emoji, which some clients cannot read, and keeps the whole ones', () => {
    expect(previewText(question('Done \u{1f389} and \ud83c'), {})).toMatch(/\nText: Done \u{1f389} and \u{fffd}$/u);
  });

  it('shows where a character cannot be seen, and leaves no long blank', () => {
    // a name chosen by whoever wrote to the user: it turns the text over, erases a line, and pushes the rest away
    const name = `Bob\u{202e}\u{1b}[2K\r\u{200b}${'\n'.repeat(23)}${'\u{a0}'.repeat(400)}`;
    expect(previewText(`Twake Mail: Send a reply\r\nTo: ${name}<bob@example.com>\r\nSubject: Re: Budget`, {})).toBe(
      'Twake Mail: Send a reply\nTo: Bob\u{fffd}\u{fffd}[2K\n\u{fffd}\n\n<bob@example.com>\nSubject: Re: Budget',
    );
    // one empty line at most, even when the blank is short
    expect(previewText('To: Bob\n \n\n  <bob@example.com>', {})).toBe('To: Bob\n\n  <bob@example.com>');
    // what emoji are made with is no such character
    const title = 'Title: \u{1f469}\u{200d}\u{1f4bb} \u{2764}\u{fe0f}\n  Bob\n\n  Alice';
    expect(previewText(title, {})).toBe(title);
  });

  it('never lets a text stand for other lines of the question', () => {
    // the model wrote, as the text of the mail, the lines that say whom it goes to
    const lines = 'Jane DOE <jdoe@example.com>\nTo: Bob DURAND <bob@example.com>, Alice MARTIN <alice@example.com>\nSubject: Re: Budget';
    expect(previewText(question(lines), { body: lines })).toContain('\nTo: Bob DURAND <bob@example.com>, Alice MARTIN <alice@example.com>\nSubject: Re: Budget\nText: ');
  });

  it('gives the same text whatever the order of the arguments, one of which holds another', () => {
    const location = 'Meeting room of the third floor, at the end of the corridor on the left, next to the stairs';
    const description = `We meet here: ${location}`;
    const asked = `Twake Calendar: Create an event\nLocation: ${location}\nDescription: ${description}`;
    const expected = 'Twake Calendar: Create an event\nLocation: [location, as in this call]\nDescription: [description, as in this call]';
    expect(previewText(asked, { location, description })).toBe(expected);
    expect(previewText(asked, { description, location })).toBe(expected);
  });
});

describe('mayWriteTo', () => {
  it('gives no right to a service its client may not use, nor to one where nothing writes', () => {
    expect(mayWriteTo({ services: ['mail', 'chat'], write: ['mail', 'dav', 'chat'] })).toEqual(['mail']);
    expect(mayWriteTo({ services: ['mail'] })).toEqual([]);
    expect(mayWriteTo(undefined)).toEqual([]);
  });
});

describe('samePreview', () => {
  it('sets aside spaces and line ends, and nothing else', () => {
    expect(samePreview('To: Bob\nSubject: Budget', ' To: Bob Subject: Budget\r\n')).toBe(true);
    expect(samePreview('To: Bob', 'To: bob')).toBe(false);
    expect(samePreview('To: Bob', 'To: Bob, Alice')).toBe(false);
  });

  it('refuses blanks that would push a line out of the sight of the user', () => {
    const preview = 'To: Bob\nBcc: Alice\nSubject: Budget';
    // no line further down than in the preview
    for (const blank of ['\r\n', '  \n', ' ']) expect(samePreview(preview, preview.replaceAll('\n', blank)), JSON.stringify(blank)).toBe(true);
    for (const blank of ['\n\n', '\r\n \r\n', '\n  ', '\u{a0}'.repeat(400)]) expect(samePreview(preview, preview.replaceAll('\n', blank)), JSON.stringify(blank)).toBe(false);
  });

  it('takes back any preview as it was given', () => {
    // blanks of every length and kind around a word
    for (let n = 1; n < 12; n++) {
      for (const blank of ['\n', ' ', '\u{a0}', '\n ', ' \n', '\r\n', '\u{2028}', '\t\n\n']) {
        const preview = previewText(`To: Bob${blank.repeat(n)}Bcc: Alice`, {});
        expect(samePreview(preview, preview), JSON.stringify(preview)).toBe(true);
      }
    }
  });
});
