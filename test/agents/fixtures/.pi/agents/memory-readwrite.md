---
description: "memory read-write — an agent with write tools gets a writable memory block."
memory: user
tools: read, write
expect_tools_present: "read, write"
expect_tools_absent: "edit"
expect_prompt_contains: "persistent memory directory, Memory scope: user"
expect_prompt_absent: "(read-only)"
---
Opting into persistent notes must not grant an unrequested edit tool.
