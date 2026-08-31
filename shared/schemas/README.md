# Shared cross-service schemas

JSON Schemas for every payload that crosses the Service A ↔ Service B
boundary (BullMQ job payloads and completion events). Both services load and
validate against these files at runtime — Service A with Ajv, Service B with
`jsonschema` — so the two codebases cannot silently drift apart. Schemas are
added alongside the features that introduce the payloads.
