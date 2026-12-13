---
article: ai-assistants
base: sha256:b35180317e16d83021b381fc1f982fd092400025660c938a7a13b6ed4338744c
title: "Read the docs from your coding assistant"
summary: "Use the same version-scoped articles as the website and keep documentation access separate from store administration."
audience: "Developers"
product: "DinkusKit documentation"
version_scope: "DinkusKit Docs MCP 1.0.0 (Streamable HTTP); published HTML, Markdown, search and llms.txt"
---

## Read the same source

The documentation is authored in the EmDash Docs collection as Portable Text. The site, Markdown exports, public search, llms.txt and the docs MCP all read the same published articles.

Each article includes product and version scope. Ask your assistant to compare that scope with the repository or installed artifact it is changing. A source-backed example is not proof that another version exports the same contract.

## Published articles and available formats

Only published articles appear on the public site. Unpublished drafts are excluded from production HTML, Markdown, search and llms.txt. Local development may preview drafts, but a production documentation request cannot reveal them. Do not use administrative access to work around an unpublished article.

For a published article, use these routes:

| Format | Route pattern |
| --- | --- |
| HTML | `/docs/<article-id>` |
| Native Markdown | `/docs/markdown/<article-id>.md` |
| Public search data | `/docs/search.json` |
| Discovery | `/llms.txt` |

Use Copy as Markdown or View as Markdown under a published article's title. The Markdown copy includes its canonical source URL, product and version scope. Start with /llms.txt to discover available articles, or use /docs/search.json. An unpublished or unknown article returns not found; if no articles have been published, llms.txt also returns not found and search returns an empty array.

## Ask for evidence before changes

A useful request is: “Find the article for integrating the installed public catalog. Read its version scope and sources, compare them with my project, and explain the mismatch before proposing code.”

Have the assistant follow links to the canonical reference instead of duplicating an API description from memory. For a test checkout, require both provider-confirmed TEST payment and the corresponding Commerce Orders record. Never let a browser return or a generated example become evidence that a payment succeeded.

## Public documentation MCP

If your assistant supports remote MCP servers, add `https://dinkuskit.com/docs/mcp` as a **Streamable HTTP** server. Leave authentication empty: you do not need a DinkusKit account or an EmDash token. This URL is for an MCP client, not a page to open in your browser.

To check the connection, ask your assistant to search the DinkusKit docs for “test order”, open **Complete and verify a test order**, and report the article’s canonical link and version scope.

1. `search_docs` finds published articles and returns their IDs, titles, canonical URLs, version scopes and short excerpts.
2. `get_docs` reads the full Markdown for an ID from those results, such as `store-owners/test-order`. Pass an article ID, not a URL. Unknown IDs and unpublished articles return no content.

The docs server is public and read-only. It is separate from the EmDash CMS MCP at `/_emdash/api/mcp` and cannot change a store, merchant account, order or payment. If your client does not support Streamable HTTP, give it the article’s public Markdown link instead.

## Next step

Read the public article for your task and check its version scope before proposing changes. Public Markdown access does not require a CMS token or permission to administer a store.

## Sources

- [Public documentation MCP implementation and scope](https://github.com/dinkuskit/dinkuskit/pull/105)
- [Documentation rollout tracker](https://github.com/dinkuskit/dinkuskit/issues/53)
