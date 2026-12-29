// M22 slice 10 (#273): change ids and phase ids become single path
// segments (specs/changes/<id>/, pending-gates/<phase>.json). The
// separator/dot-segment rejection (slices 5/8) missed the Windows
// alias forms: a trailing dot or space is stripped by Win32
// (`foo.` / `foo ` open `foo`), a colon opens an NTFS alternate
// data stream (`foo:bar`), and reserved device names (CON, NUL,
// COM1, ...) never name a real directory. Each aliases or shadows
// another change's mirror / another phase's gate file instead of
// naming its own — reject loud, same as separators.
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

// M22 slice 11 (#275): Unicode format characters are invisible in
// logs and terminals — `execute\u200b` (ZWSP) coexisted with
// `execute` as a visually identical phase with its own budget
// counter and gate file, and a ZWSP/BOM change_id opened a
// lookalike mirror directory that reset the counters while every
// log line looked unchanged. Bidi controls additionally reorder
// how the id renders. Ids are machine names; none of these belong
// in one. Covers soft hyphen, Arabic letter mark, Mongolian vowel
// separator, ZWSP/ZWNJ/ZWJ/LRM/RLM, bidi embeddings/overrides/
// isolates, word joiner + invisible operators, BOM, variation
// selectors and tag characters.
const FORMAT_CHARS = /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufe00-\ufe0f\ufeff]|\u{e0001}|[\u{e0020}-\u{e007f}]/u;

export function isValidIdSegment(id) {
  return typeof id === 'string'
    && id.trim() !== ''
    && id !== '.' && id !== '..'
    && !/[/\\\0:*?"<>|]/.test(id)
    // eslint-disable-next-line no-control-regex
    && !/[\u0000-\u001f\u007f]/.test(id)
    && !FORMAT_CHARS.test(id)
    && !/[. ]$/.test(id)
    && !WINDOWS_RESERVED.test(id);
}

// Identity fold for ids that name filesystem entries: case- and
// normalization-insensitive filesystems (APFS/NTFS defaults)
// present `Execute`/`execute` and NFC/NFD spellings as the same
// entry, so uniqueness and attribution must compare folded.
export function foldIdSegment(id) {
  return typeof id === 'string' ? id.normalize('NFC').toLowerCase() : id;
}
