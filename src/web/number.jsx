// A number field that does not fight what is being typed. "1e" after "1" is no number yet: the browser reports it as
// empty, and a field React controls would be set back to "1" — with the complaint about it left standing. So the text
// is the browser's, and the field is written only when the value becomes another one than what was typed here. And it
// listens to `input`, not React's `change`: that one is left out when the reported text stays the same, and an empty field
// and "-" report the same.
import { useLayoutEffect, useRef } from 'react';
import { word } from './boards.mjs';

const same = (a, b) => (a ?? '') === (b ?? '');

// onNumber(number, or undefined for an empty field); onHalf(): what is there is not a number
export function NumberInput({ value, onNumber, onHalf, ...rest }) {
  const el = useRef(null); const sent = useRef(value); const first = useRef(word(value));
  useLayoutEffect(() => { if (!same(value, sent.current)) { sent.current = value; el.current.value = word(value); } }, [value]);
  return <input type="number" ref={el} defaultValue={first.current} {...rest} onInput={e => {
    if (e.target.validity && e.target.validity.badInput) { onHalf(); return; }
    const n = e.target.value === '' ? undefined : Number(e.target.value);
    if (n !== undefined && !Number.isFinite(n)) { onHalf(); return; }   // (1e999, in a browser that does not call it bad input)
    sent.current = n; onNumber(n);
  }} />;
}
