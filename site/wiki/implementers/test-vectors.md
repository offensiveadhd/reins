---
title: Test vectors
description: Language-neutral test vectors for the parts of the protocol that two implementations have to compute identically. Fixed inputs and expected outputs, browsable here and downloadable as JSON.
order: 30
---

## What they are

The conformance suite includes language-neutral test vectors: fixed inputs and expected outputs for authentication proofs, sealed frames, the pointer frame layout, deltas, policy decisions and more. They were computed independently of the reference implementation, for anyone writing another one.

`conformance/tools/make-vectors.mjs` generates them from the formulas in the specification with `node:crypto` only. It imports nothing from the reference packages. The suite then checks that the reference implementation reproduces them.

## The files

There are {{fact name="vectorFiles"}} files. Each has a page here that shows its content, and each can be downloaded as it is in the repository.

<!-- @vectors -->

Each file is self-describing: `spec` names the section, `formula`, `layout` or `rule` restates the rule, and `note` explains the cases. Byte strings are hex, and base64url values are unpadded (RFC 4648 section 5).

## How to use them

<!-- @table file="conformance/README.md" under="Using the vectors from another implementation" n="1" has="auth.json" -->

Start with `auth.json` and `seal.json`. An implementation that reproduces those two has the proofs and the frame MACs right, which is what a handshake and a sealed session with the reference hub rest on.

## Regenerating

After a change to the specification:

```bash
node conformance/tools/make-vectors.mjs          # write vectors/*.json
node conformance/tools/make-vectors.mjs --check  # exit 1 if a file would change
```

The pages here are built from the files in the repository, so they always show what the suite checks.

## Further reading

- [Writing another implementation](writing-an-implementation.md)
- [The conformance suite](/conformance/README.md)
- [Requirements index](requirements.md)
