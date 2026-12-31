---
"@studio/app": patch
---

Long chats keep saving: each save adds the new messages instead of rewriting the whole chat, and a chat whose file changes while it's open is written again in full.
