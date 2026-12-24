---
title: Requirements index
description: Every requirement the conformance suite checks, grouped by section of the specification, with the normative sentences it covers and the tests that check it. Generated from conformance/requirements.json.
order: 40
---

## How to read this

The conformance suite is traceable to the specification. `conformance/requirements.json` maps every requirement to its section and its tests, and each test name starts with the id of the requirement it checks.

A meta-test keeps the map honest. It fails if a normative sentence (MUST, MUST NOT, SHALL) or a rule of section 14 has no entry, if a quote no longer occurs in the specification, or if an entry names a test that does not exist. So the specification cannot gain a requirement without gaining a test.

Ids are grouped by prefix: `TR` transports, `FR` framing, `HS` handshake, `RQ` requests and events, `MAN` manifest, `GR` grants, `M` methods, `OBS` observation, `PTR` the pointer stream, `POL` policy, `HUB` hub behaviour, `LV` levels, rules and the panel, `CH` chat, `OR` origins, `EL` Electron, `MCP` the adapter, `VER` versioning, `WT` requests that wait at the surface, `WH` their tickets and answers at the hub, `CT` a request's time, `OF` offers at attach, `RT` a rule for a time, `RC` the rate cap on unasked runs, `AD` the notice after a refusal, `AT` the attention event, `PV` preview, `PR` content others wrote, `UN` undo, `TW` tripwires, `CS` the carried socket, `PS` passes, `TB` any tab, `ERR` error codes, and `S14` the security requirements. Test names that start with `VEC` check the [test vectors](test-vectors.md).

What the suite does not check, or only partly, is listed under "Coverage limits" in [The conformance suite](/conformance/README.md#coverage-limits).

<!-- @requirements -->
