import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as http from "node:http";
import { PassThrough } from "node:stream";
import { after, before, describe, it } from "node:test";
import * as zlib from "node:zlib";
import { loadPiExtension } from "../helpers/load-pi-extension.mjs";

const ext = await loadPiExtension("home/pi/agent/extensions/web-fetch.ts");
const {
  createWebFetchToolDefinition,
  decodeResponseBody,
  formatPaginatedOutput,
  htmlToText,
  isBlockedIp,
  parseAndValidateUrl,
  parseCharset,
  readBoundedBody,
  redactUrlForDisplay,
  resolveAndValidateHost,
  sliceUtf8Bytes,
  splitLines,
  stripUnsafeControlChars,
} = ext;

const mockTheme = {
  fg: (color, text) => `[${color}:${text}]`,
  bold: (text) => `*${text}*`,
};

describe("web_fetch extension registration", () => {
  it("registers the web_fetch tool via default export", () => {
    const registered = [];
    ext.default({
      registerTool(def) {
        registered.push(def);
      },
    });
    assert.equal(registered.length, 1);
    assert.equal(registered[0].name, "web_fetch");
    assert.equal(registered[0].label, "fetch");
    assert.deepEqual(registered[0].annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    });
    assert.ok(
      registered[0].promptGuidelines.some((g) => /untrusted/iu.test(g)),
      "expected untrusted-content prompt guideline",
    );
  });
});

describe("URL & SSRF validation", () => {
  it("blocks non-http(s) schemes, embedded credentials, and local hostnames", () => {
    const badUrls = [
      "not-a-url",
      "file:///etc/passwd",
      "ftp://example.com/file",
      "data:text/plain,hello",
      "javascript:alert(1)",
      "http://user:pass@example.com/",
      "https://token@example.com/",
      "http://localhost/",
      "http://localhost:8080/api",
      "http://sub.localhost/",
      "http://printer.local/",
      "http://service.internal/",
      "http://router.home.arpa/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://metadata.goog/",
      "http://intranet/admin",
      "http://redis:6379/",
    ];
    for (const url of badUrls) {
      assert.throws(() => parseAndValidateUrl(url), `expected ${url} to be rejected`);
    }

    // Valid public IPv6 literal (no dots) must still pass URL validation.
    assert.doesNotThrow(() =>
      parseAndValidateUrl("https://[2606:2800:220:1:248:1893:25c8:1946]/"),
    );
  });

  it("blocks private, loopback, link-local, metadata, CGNAT, and multicast IPv4 ranges", () => {
    const blockedV4 = [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "10.255.255.254",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "127.255.255.254",
      "168.63.129.16",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.0.0.1",
      "192.0.2.1",
      "192.88.99.2",
      "192.168.0.1",
      "198.18.0.1",
      "198.19.255.254",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
    ];
    for (const ip of blockedV4) {
      assert.equal(isBlockedIp(ip), true, `expected IPv4 ${ip} to be blocked`);
    }

    const publicV4 = ["1.1.1.1", "8.8.8.8", "93.184.216.34", "100.63.255.255", "172.32.0.1"];
    for (const ip of publicV4) {
      assert.equal(isBlockedIp(ip), false, `expected public IPv4 ${ip} to be allowed`);
    }
  });

  it("blocks loopback, ULA, link-local, multicast, IPv4-mapped, NAT64, Teredo, and 6to4 private IPv6", () => {
    const blockedV6 = [
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:169.254.169.254",
      "::ffff:10.0.0.1",
      "::ffff:0:127.0.0.1",
      "0:0:0:0:0:FFFF:7F00:1",
      "fe80::1%lo0",
      "garbage",
      "64:ff9b::127.0.0.1",
      "64:ff9b:1::1",
      "100::1",
      "2001::1",
      "2001:2::1",
      "2001:10::1",
      "2001:20::1",
      "2001:db8::1",
      "2002:7f00:0001::1",
      "2002:0a00:0001::1",
      "2002:0101:0101::1",
      "3fff::1",
      "400::1",
      "5f00::1",
      "fc00::1",
      "fd12:3456::1",
      "fe00::1",
      "fe80::1",
      "fec0::1",
      "ff02::1",
    ];
    for (const ip of blockedV6) {
      assert.equal(isBlockedIp(ip), true, `expected IPv6 ${ip} to be blocked`);
    }

    const publicV6 = ["2606:2800:220:1:248:1893:25c8:1946", "2001:4860:4860::8888", "::ffff:1.1.1.1"];
    for (const ip of publicV6) {
      assert.equal(isBlockedIp(ip), false, `expected public IPv6 ${ip} to be allowed`);
    }
  });

  it("blocks hex/integer IP literals canonicalized by URL parser", async () => {
    const tool = createWebFetchToolDefinition();
    for (const url of ["http://0x7f000001/", "http://2130706433/", "http://[::ffff:127.0.0.1]/"]) {
      await assert.rejects(
        () => tool.execute("id", { url }, undefined, undefined),
        /Blocked non-public IP/u,
      );
    }
  });

  it("blocks dual-homed DNS if any resolved address is non-public", async () => {
    const url = parseAndValidateUrl("https://dual-homed.example.com/");
    const fakeLookup = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.5", family: 4 },
    ];
    await assert.rejects(
      () => resolveAndValidateHost(url, AbortSignal.timeout(5000), fakeLookup),
      /Blocked non-public resolved IP 10\.0\.0\.5/u,
    );
  });

  it("aborts hung DNS lookups when AbortSignal fires", async () => {
    const url = parseAndValidateUrl("https://slow-dns.example.com/");
    const controller = new AbortController();
    const neverResolvingLookup = () => new Promise(() => {});

    setTimeout(() => controller.abort(new Error("cancelled by user")), 25);
    const start = Date.now();
    await assert.rejects(
      () => resolveAndValidateHost(url, controller.signal, neverResolvingLookup),
      /cancelled by user/u,
    );
    assert.ok(Date.now() - start < 2000, "DNS abort should reject promptly");
  });
});

describe("Pagination and truncation", () => {
  it("does not emit bogus EOF pagination on files ending with a trailing newline", () => {
    assert.deepEqual(splitLines("hello\n"), ["hello"]);
    assert.deepEqual(splitLines("a\nb\n"), ["a", "b"]);
    assert.deepEqual(splitLines(""), []);

    const res = formatPaginatedOutput({
      url: "https://example.com/file.txt",
      finalUrl: "https://example.com/file.txt",
      status: 200,
      mediaType: "text/plain",
      fullText: "line1\nline2\n",
      downloadTruncated: false,
      extractedHtml: false,
    });

    assert.equal(res.details.totalLines, 2);
    assert.equal(res.details.startLine, 1);
    assert.equal(res.details.endLine, 2);
    assert.equal(res.details.truncated, false);
    assert.match(res.text, /Lines: 1-2\/2/u);
    assert.doesNotMatch(res.text, /Use offset=/u);
  });

  it("handles trailing blank lines consistently without losing line count", () => {
    const res = formatPaginatedOutput({
      url: "https://example.com/blank.txt",
      finalUrl: "https://example.com/blank.txt",
      status: 200,
      mediaType: "text/plain",
      fullText: "a\n\n",
      downloadTruncated: false,
      extractedHtml: false,
    });
    assert.equal(res.details.totalLines, 2);
    assert.equal(res.details.endLine, 2);
    assert.equal(res.details.truncated, false);
    assert.doesNotMatch(res.text, /Use offset=/u);
    assert.ok(res.text.endsWith("---\na\n"), "should not emit an extra synthetic newline");

    const page2 = formatPaginatedOutput({
      url: "https://example.com/blank.txt",
      finalUrl: "https://example.com/blank.txt",
      status: 200,
      mediaType: "text/plain",
      fullText: "a\n\n",
      offset: 2,
      downloadTruncated: false,
      extractedHtml: false,
    });
    assert.equal(page2.details.startLine, 2);
    assert.equal(page2.details.endLine, 2);
    assert.equal(page2.details.outputBytes, 0);
    assert.equal(page2.details.truncated, false);
  });

  it("handles exact byte limit without false truncation", () => {
    const exact = formatPaginatedOutput({
      url: "https://example.com/exact.txt",
      finalUrl: "https://example.com/exact.txt",
      status: 200,
      mediaType: "text/plain",
      fullText: "abc\ndef\n",
      maxBytes: 7,
      downloadTruncated: false,
      extractedHtml: false,
    });
    assert.equal(exact.details.endLine, 2);
    assert.equal(exact.details.outputBytes, 7);
    assert.equal(exact.details.truncated, false);
  });

  it("paginates multi-line files cleanly across offset/limit without looping", () => {
    const body = "one\ntwo\nthree\n";
    const p1 = formatPaginatedOutput({
      url: "https://example.com/a",
      finalUrl: "https://example.com/a",
      status: 200,
      mediaType: "text/plain",
      fullText: body,
      offset: 1,
      limit: 2,
      downloadTruncated: false,
      extractedHtml: false,
    });
    assert.equal(p1.details.endLine, 2);
    assert.equal(p1.details.truncated, true);
    assert.match(p1.text, /Use offset=3 to read more/u);

    const p2 = formatPaginatedOutput({
      url: "https://example.com/a",
      finalUrl: "https://example.com/a",
      status: 200,
      mediaType: "text/plain",
      fullText: body,
      offset: 3,
      limit: 2,
      downloadTruncated: false,
      extractedHtml: false,
    });
    assert.equal(p2.details.startLine, 3);
    assert.equal(p2.details.endLine, 3);
    assert.equal(p2.details.truncated, false);
    assert.doesNotMatch(p2.text, /Use offset=/u);
  });

  it("handles oversized single lines (>50KB minified JSON/JS) without infinite offset loop", () => {
    const hugeLine = `{"data":"${"x".repeat(60_000)}"}`;
    const single = formatPaginatedOutput({
      url: "https://example.com/min.json",
      finalUrl: "https://example.com/min.json",
      status: 200,
      mediaType: "application/json",
      fullText: hugeLine,
      downloadTruncated: false,
      extractedHtml: false,
    });
    assert.equal(single.details.startLine, 1);
    assert.equal(single.details.endLine, 1);
    assert.equal(single.details.truncated, true);
    assert.ok(single.details.outputBytes > 0 && single.details.outputBytes <= 50 * 1024);
    assert.match(single.text, /single-line limit/u);
    assert.doesNotMatch(single.text, /Use offset=1/u);

    // When a second line follows the oversized first line, suggest offset=2 (advancing!).
    const multi = formatPaginatedOutput({
      url: "https://example.com/min.js",
      finalUrl: "https://example.com/min.js",
      status: 200,
      mediaType: "application/javascript",
      fullText: `${hugeLine}\nsecond line\n`,
      downloadTruncated: false,
      extractedHtml: false,
    });
    assert.match(multi.text, /Use offset=2 for subsequent lines/u);

    // Oversized line at offset > 1 should also truncate without suggesting a stuck offset.
    const offsetHuge = formatPaginatedOutput({
      url: "https://example.com/min2.js",
      finalUrl: "https://example.com/min2.js",
      status: 200,
      mediaType: "application/javascript",
      fullText: `header\n${hugeLine}\ntail\n`,
      offset: 2,
      downloadTruncated: false,
      extractedHtml: false,
    });
    assert.equal(offsetHuge.details.startLine, 2);
    assert.equal(offsetHuge.details.endLine, 2);
    assert.equal(offsetHuge.details.truncated, true);
    assert.match(offsetHuge.text, /Use offset=3 for subsequent lines/u);
  });

  it("sliceUtf8Bytes never splits multi-byte UTF-8 characters", () => {
    const emojis = "🎉".repeat(10); // 4 bytes each = 40 bytes
    const sliced = sliceUtf8Bytes(emojis, 10);
    assert.equal(sliced, "🎉🎉");
    assert.equal(Buffer.byteLength(sliced, "utf8"), 8);
  });

  it("throws when offset is past end of file (including empty responses)", () => {
    assert.throws(
      () =>
        formatPaginatedOutput({
          url: "https://example.com/a",
          finalUrl: "https://example.com/a",
          status: 200,
          mediaType: "text/plain",
          fullText: "only-one-line\n",
          offset: 2,
          downloadTruncated: false,
          extractedHtml: false,
        }),
      /Offset 2 is beyond end of response \(1 lines\)/u,
    );
    assert.throws(
      () =>
        formatPaginatedOutput({
          url: "https://example.com/empty",
          finalUrl: "https://example.com/empty",
          status: 200,
          mediaType: "text/plain",
          fullText: "",
          offset: 2,
          downloadTruncated: false,
          extractedHtml: false,
        }),
      /Offset 2 is beyond end of response \(0 lines\)/u,
    );
  });
});

describe("HTML extraction and charset decoding", () => {
  it("avoids ReDoS / event-loop freeze on 1 MiB of unclosed comments or tags", () => {
    const payloads = [
      "<!--".repeat(262_144),
      "<script".repeat(150_000),
      "<div ".repeat(200_000),
      `<p>visible</p>${"<!--".repeat(200_000)}`,
    ];
    for (const payload of payloads) {
      const start = Date.now();
      const out = htmlToText(payload);
      const elapsed = Date.now() - start;
      assert.ok(elapsed < 2000, `htmlToText took ${elapsed}ms on adversarial payload`);
      if (payload.startsWith("<p>visible</p>")) {
        assert.equal(out, "visible");
      }
    }
  });

  it("drops truncated <script>, <style>, and <head> blocks without leaking them", () => {
    const truncatedScript = "<html><body><p>Hello</p><script>const secret = 1; // cut off";
    assert.equal(htmlToText(truncatedScript), "Hello");

    const truncatedStyle = "<html><body><p>World</p><style>body { color: red;";
    assert.equal(htmlToText(truncatedStyle), "World");

    const truncatedHead = "<html><head><title>Doc</title><meta name='x'";
    assert.equal(htmlToText(truncatedHead), "Title: Doc");
  });

  it("preserves indentation inside <pre> blocks while collapsing prose whitespace", () => {
    const html = `
      <html>
        <head><title>Code &amp; Docs</title></head>
        <body>
          <p>Some    spaced   text &mdash; here.</p>
          <pre>def foo():
    if True:
        return "bar"</pre>
          <ul><li>Item 1</li><li>Item 2</li></ul>
        </body>
      </html>
    `;
    const out = htmlToText(html);
    assert.match(out, /^Title: Code & Docs/u);
    assert.match(out, /Some spaced text — here\./u);
    assert.match(out, /def foo\(\):\n    if True:\n        return "bar"/u);
    assert.match(out, /- Item 1\n- Item 2/u);
  });

  it("decodes declared charsets and falls back to UTF-8 on unknown charsets", () => {
    assert.equal(parseCharset('text/html; charset="ISO-8859-1"'), "ISO-8859-1");
    const latin1Cafe = Buffer.from([0x63, 0x61, 0x66, 0xe9]); // "café" in ISO-8859-1
    assert.equal(decodeResponseBody(latin1Cafe, "text/plain; charset=iso-8859-1"), "café");
    assert.equal(
      decodeResponseBody(Buffer.from("café", "utf8"), "text/plain; charset=not-a-real-charset"),
      "café",
    );
  });
  it("handles omitted </head>, bare '<' in prose, Turkish 'İ' index alignment, <script .../>, XHTML, and ignored <title> in comments/SVG", () => {
    // Omitted </head> (valid in HTML) must not drop the document body.
    const noCloseHead = "<html><head><title>Minified</title><meta charset=utf-8><body><p>Body text</p></body></html>";
    assert.equal(htmlToText(noCloseHead), "Title: Minified\n\nBody text");

    // Turkish dotted capital İ expands from 1 to 2 code units in .toLowerCase() — ASCII lowercasing keeps indices aligned.
    const turkish = "<html><body><p>İstanbul</p><script>const hidden = 1;</script><p>After</p></body></html>";
    assert.equal(htmlToText(turkish), "İstanbul\nAfter");

    // Bare `<` in prose must not swallow text up to the next `>`.
    const math = "<p>Check if a < b and c > d today.</p>";
    assert.equal(htmlToText(math), "Check if a < b and c > d today.");

    // HTML <script src=x/> is NOT self-closing; its body must still be skipped.
    const slashScript = "<p>Before</p><script src=x/>alert(1)</script><p>After</p>";
    assert.equal(htmlToText(slashScript), "Before\nAfter");

    // In XHTML (application/xhtml+xml), self-closing <script/> and <style/> are valid and must not drop the body.
    const xhtml = "<html><head><script src='app.js'/><style/></head><body><p>XHTML body</p></body></html>";
    assert.equal(htmlToText(xhtml, { xhtml: true }), "XHTML body");

    // <title> inside comments, scripts, or SVGs must not override the real document title.
    const svgTitle =
      "<html><!-- <title>Comment Title</title> --><head><script>const s='<title>Script</title>';</script>" +
      "<svg><title>Icon</title></svg><title>Real Title</title></head><body><p>Body</p></body></html>";
    assert.equal(htmlToText(svgTitle), "Title: Real Title\n\nBody");

    // XHTML CDATA preserves literal text (including `>` and `&amp;`) and processing instructions end at `?>`.
    const xhtmlCdata =
      "<?xml version='1.0'?><?pi a > b ?><html><body><p><![CDATA[a > b &amp; c]]></p></body></html>";
    assert.equal(htmlToText(xhtmlCdata, { xhtml: true }), "a > b &amp; c");

    // Nested <template> / <svg> (and "</template>" inside <script>) must not leak hidden subtrees.
    const nestedTemplate =
      "<html><body><p>Before</p><template><template>inner</template><script>const x='</template>';</script>outer hidden</template><p>After</p></body></html>";
    assert.equal(htmlToText(nestedTemplate), "Before\nAfter");

    // Unquoted attribute ending in `/` on HTML <pre> must not treat <pre> as self-closing.
    const htmlPreSlash = "<pre data-path=/foo/>\n    indented\n</pre>";
    assert.equal(htmlToText(htmlPreSlash), "    indented");

    // Omitted </td> and whitespace between closed cells both produce single tab separators.
    const tableNoClose = "<table><tr><td>a<td>b</tr><tr><td>c</td> <td>d</td></tr></table>";
    assert.equal(htmlToText(tableNoClose), "a\tb\nc\td");

    // Self-closing <style/> / <script/> inside inline <svg> (including <svg> nested in <template>)
    // must not drop the page body in plain HTML.
    const svgSelfClose =
      "<html><body><svg><style/><script/></svg><template><svg><style/></svg></template><p>After SVG</p></body></html>";
    assert.equal(htmlToText(svgSelfClose), "After SVG");

    // Self-closing <title/> inside <svg> must not consume the real document <title>,
    // and mismatched inner tags inside <template> must still recover at </template>.
    assert.equal(
      htmlToText("<html><head><svg><title/></svg><title>Real</title></head><body><p>Body</p></body></html>"),
      "Title: Real\n\nBody",
    );
    assert.equal(
      htmlToText("<html><body><template><noscript></template><p>After</p></body></html>"),
      "After",
    );
    assert.equal(htmlToText("<?legacy><p>Visible</p>"), "Visible");

    // Lone UTF-16 surrogate numeric entities map to U+FFFD instead of emitting ill-formed surrogates.
    assert.equal(htmlToText("<p>&#xD800;ok</p>"), "\ufffdok");
  });

  it("prevents HTML numeric entities from reintroducing ANSI/control escapes", () => {
    const entitySmuggled =
      "<html><head><title>Bad &#x1b;]52;c;YWJj&#7;Title</title></head>" +
      "<body><p>Hi &#x1b;[31mred&#x1b;[0m &#x9b;31m &#7;there</p></body></html>";
    const extracted = stripUnsafeControlChars(htmlToText(entitySmuggled));
    assert.doesNotMatch(extracted, /\u001b|\u0007|\u009b/u);
    assert.match(extracted, /Title: Bad \]52;c;YWJjTitle/u);
    assert.match(extracted, /Hi \[31mred\[0m 31m there/u);
  });

  it("strips ANSI/OSC/DCS escape sequences and unsafe C0/C1 controls without deleting text after unterminated ESC", () => {
    const dirty =
      "hello \u001b[31mred\u001b[0m\t" +
      "\u001b]52;c;c2VjcmV0\u0007" +
      "\u001b]8;;https://evil.test\u001b\\link\u001b]8;;\u001b\\" +
      "\u001bP1$rpayload\u001b\\" +
      "a\u0008b\u0007c\u009b31m\n" +
      "café 🎉";
    assert.equal(stripUnsafeControlChars(dirty), "hello red\tlinkabc31m\ncafé 🎉");

    // Unterminated ESC ] or ESC P must not erase the remainder of the document.
    assert.equal(stripUnsafeControlChars("before \u001b]still visible"), "before still visible");
    assert.equal(stripUnsafeControlChars("before \u001bPstill visible"), "before still visible");

    // Unicode bidi override / isolate controls must also be stripped to prevent visual spoofing.
    assert.equal(stripUnsafeControlChars("safe\u202efake\u2066dir\u2069"), "safefakedir");

    const start = Date.now();
    stripUnsafeControlChars("\u001bP".repeat(200_000));
    stripUnsafeControlChars("\u001b]".repeat(200_000));
    assert.ok(Date.now() - start < 2000, "stripUnsafeControlChars must run in linear time");
  });

  it("rejects immediately when readBoundedBody receives an already-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort(new Error("already cancelled"));
    const fakeRes = Object.assign(new EventEmitter(), {
      complete: false,
      destroyed: false,
      destroy() {
        this.destroyed = true;
      },
    });
    await assert.rejects(
      () => readBoundedBody(fakeRes, "", 1024, controller.signal),
      /already cancelled/u,
    );
    assert.equal(fakeRes.destroyed, true);
  });

  it("rejects premature stream closure instead of returning silent partial content", async () => {
    const fakeRes = new PassThrough();
    const promise = readBoundedBody(fakeRes, "", 1024, AbortSignal.timeout(5000));
    fakeRes.write(Buffer.from("partial body"));
    setTimeout(() => fakeRes.destroy(), 10);
    await assert.rejects(() => promise, /Response terminated prematurely/u);
  });

  it("rejects Object prototype keys passed as Content-Encoding without reading the body", async () => {
    for (const encoding of ["constructor", "toString", "__proto__"]) {
      const fakeRes = new PassThrough();
      await assert.rejects(
        () => readBoundedBody(fakeRes, encoding, 1024, AbortSignal.timeout(5000)),
        /Unsupported Content-Encoding/u,
      );
      assert.equal(fakeRes.destroyed, true);
    }
  });
});

describe("TUI renderResult and renderCall", () => {
  it("redacts sensitive query/fragment params, userinfo, and control chars in display URLs", () => {
    const tool = createWebFetchToolDefinition();
    const url =
      "https://example.com/file?tab=cli&api_key=s1&accessToken=s2&clientSecret=s3&X-Amz-Signature=s4&author=alice&monkey=yes&page=2#access_token=fragsec&view=top";
    const redacted = redactUrlForDisplay(url);
    assert.doesNotMatch(redacted, /s1|s2|s3|s4|fragsec/u);
    assert.match(redacted, /tab=cli/u);
    assert.match(redacted, /author=alice/u);
    assert.match(redacted, /monkey=yes/u);
    assert.match(redacted, /page=2/u);
    assert.match(redacted, /view=top/u);

    // Embedded credentials, SPA hash-router tokens, and malformed URLs must never leak secrets or controls.
    const credsRedacted = redactUrlForDisplay("https://alice:hunter2@example.com/path");
    assert.doesNotMatch(credsRedacted, /alice|hunter2/u);

    const spaHash = redactUrlForDisplay("https://example.com/#/callback?token=spasec&tab=1");
    assert.doesNotMatch(spaHash, /spasec/u);
    assert.match(spaHash, /tab=1/u);

    const dirtyInvalid = redactUrlForDisplay(
      "https://bob\n:pw123@example.com:99999/p\u001b]52;c;YWJj\u0007?token=badsec#access_token=badfrag",
    );
    assert.equal(dirtyInvalid, "[invalid URL]");
    assert.throws(
      () => parseAndValidateUrl("http://bad\u001b[31mhost:99999/?token=errsec"),
      (err) => err.message === "Invalid URL: [invalid URL]",
    );

    const rendered = tool.renderCall({ url }, mockTheme, {}).render(240).join("\n");
    assert.doesNotMatch(rendered, /s1|s2|s3|s4|fragsec/u);
    assert.match(rendered, /tab=cli/u);
  });

  it("renders Pi thrown errors (details: {} + context.isError: true) as errors, not green undefined", () => {
    const tool = createWebFetchToolDefinition();
    const component = tool.renderResult(
      { content: [{ type: "text", text: "Blocked non-public IP address: 127.0.0.1" }], details: {} },
      { expanded: false, isPartial: false },
      mockTheme,
      { isError: true },
    );
    const rendered = component.render(120).join("\n");
    assert.match(rendered, /\[error:Blocked non-public IP address: 127\.0\.0\.1\]/u);
    assert.doesNotMatch(rendered, /undefined/u);
    assert.doesNotMatch(rendered, /\[success:/u);
  });

  it("renders successful and truncated results cleanly", () => {
    const tool = createWebFetchToolDefinition();
    const component = tool.renderResult(
      {
        content: [{ type: "text", text: "URL: https://example.com\n---\nhi" }],
        details: {
          url: "https://example.com",
          finalUrl: "https://example.com",
          status: 200,
          contentType: "text/plain",
          totalLines: 100,
          startLine: 1,
          endLine: 50,
          outputBytes: 1024,
          truncated: true,
          downloadTruncated: false,
          extractedHtml: false,
        },
      },
      { expanded: false, isPartial: false },
      mockTheme,
      { isError: false },
    );
    const rendered = component.render(120).join("\n");
    assert.match(rendered, /\[success:200\]/u);
    assert.match(rendered, /lines 1-50\/100/u);
    assert.match(rendered, /\[warning: \(truncated\)\]/u);
  });
});

describe("Local HTTP integration tests (offline)", () => {
  let server;
  let port;
  let tool;
  let lastRequest;
  // Decoded size (12,280 B) is strictly below the 12,288 B cap, while level-0 gzip
  // framing pushes raw compressed bytes above 12,288 B — guaranteeing the raw-cap path runs.
  const hugeRawPrefix = "RAW_CAP_PREFIX_OK\n";
  const hugeRawPlain = Buffer.from(hugeRawPrefix + "x".repeat(12_280 - hugeRawPrefix.length));
  const hugeRawCompressed = zlib.gzipSync(hugeRawPlain, { level: 0 });

  before(async () => {
    server = http.createServer((req, res) => {
      lastRequest = { method: req.method, accept: String(req.headers.accept ?? "") };
      const pathname = (req.url ?? "").split("?")[0];
      switch (pathname) {
        case "/plain":
          res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
          res.end("alpha\nbeta\ngamma\n");
          break;
        case "/latin1":
          res.writeHead(200, { "content-type": "text/plain; charset=iso-8859-1" });
          res.end(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
          break;
        case "/html":
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end("<html><head><title>Hi</title></head><body><p>Body</p></body></html>");
          break;
        case "/gzip":
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-encoding": "gzip",
          });
          res.end(zlib.gzipSync(Buffer.from("compressed hello\n")));
          break;
        case "/br":
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-encoding": "br",
          });
          res.end(zlib.brotliCompressSync(Buffer.from("brotli hello\n")));
          break;
        case "/empty-gzip":
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-encoding": "gzip",
          });
          res.end();
          break;
        case "/unsupported-encoding":
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-encoding": "zstd",
          });
          res.end("raw");
          break;
        case "/stacked-encoding":
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-encoding": "gzip, br",
          });
          res.end("raw");
          break;
        case "/redirect-ok":
          res.writeHead(302, { location: "/plain" });
          res.end();
          break;
        case "/redirect-ssrf":
          res.writeHead(302, { location: "http://127.0.0.1/secret" });
          res.end();
          break;
        case "/redirect-localhost":
          res.writeHead(302, { location: "http://localhost/secret" });
          res.end();
          break;
        case "/redirect-bad-location":
          res.writeHead(302, { location: "http://[invalid" });
          res.end();
          break;
        case "/redirect-loop":
          res.writeHead(302, { location: "/redirect-loop" });
          res.end();
          break;
        case "/binary-type":
          res.writeHead(200, { "content-type": "application/pdf" });
          res.end("%PDF-1.7");
          break;
        case "/binary-nul":
          res.writeHead(200, { "content-type": "text/plain" });
          res.end(Buffer.from([0x61, 0x00, 0x62]));
          break;
        case "/binary-late-nul": {
          // NUL byte after 8 KiB must still be detected across the bounded buffer.
          const buf = Buffer.alloc(10_000, 0x61);
          buf[9_500] = 0x00;
          res.writeHead(200, { "content-type": "text/plain" });
          res.end(buf);
          break;
        }
        case "/ansi-body":
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("safe \u001b[31mspoof\u001b[0m \u001b]52;c;YWJj\u0007end\n");
          break;
        case "/ansi-html":
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(
            "<html><head><title>T&#x1b;]52;c;YWJj&#7;</title></head><body><p>Body &#x1b;[31mhi&#x1b;[0m</p></body></html>",
          );
          break;
        case "/ansi-error":
          res.writeHead(500, "Internal Server Error", { "content-type": "text/plain" });
          res.end("bad \u001b[31merror\u001b[0m\u0007");
          break;
        case "/premature-close":
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-length": "1000",
          });
          res.write("only-partial", () => res.socket.destroy());
          break;
        case "/gzip-premature-close": {
          // Valid complete gzip member followed by premature HTTP close before Content-Length is met.
          const member = zlib.gzipSync(Buffer.from("early-decoded\n"));
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-encoding": "gzip",
            "content-length": String(member.length + 500),
          });
          res.write(member, () => setTimeout(() => res.socket.destroy(), 20));
          break;
        }
        case "/upgrade":
          res.socket.end(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
          );
          break;
        case "/redirect-secret":
          res.writeHead(302, { location: "/plain?X-Amz-Signature=topsecret123&tab=1" });
          res.end();
          break;
        case "/error-corrupt-gzip":
          res.writeHead(502, "Bad Gateway", {
            "content-type": "text/plain",
            "content-encoding": "gzip",
          });
          res.end(Buffer.from("not-valid-gzip-bytes"));
          break;
        case "/huge-decompressed":
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-encoding": "gzip",
          });
          res.end(zlib.gzipSync(Buffer.from("a".repeat(32_768))));
          break;
        case "/utf16":
          res.writeHead(200, { "content-type": "text/plain; charset=utf-16le" });
          res.end(Buffer.from("Hello UTF-16 world\n", "utf16le"));
          break;
        case "/xhtml":
          res.writeHead(200, { "content-type": "application/xhtml+xml; charset=utf-8" });
          res.end("<html><head><script src='a.js'/><title>X</title></head><body><p>Kept</p></body></html>");
          break;
        case "/huge-raw-compressed":
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-encoding": "gzip",
          });
          res.end(hugeRawCompressed);
          break;
        case "/exact-cap":
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("a".repeat(12_288));
          break;
        case "/corrupt-gzip-200":
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-encoding": "gzip",
          });
          res.end(Buffer.from("not-valid-gzip-bytes"));
          break;
        case "/truncated-gzip-200": {
          const valid = zlib.gzipSync(Buffer.from("hello world\n"));
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-encoding": "gzip",
          });
          res.end(valid.subarray(0, valid.length - 6));
          break;
        }
        case "/corrupt-huge-gzip":
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-encoding": "gzip",
          });
          res.end(Buffer.alloc(16_384, 0x41));
          break;
        case "/corrupt-gzip-then-stall":
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-encoding": "gzip",
          });
          res.write(Buffer.from("not-valid-gzip-bytes"));
          setTimeout(() => {
            if (!res.destroyed) res.end();
          }, 3000).unref();
          break;
        case "/bomb-then-stall":
          res.writeHead(200, {
            "content-type": "text/plain",
            "content-encoding": "gzip",
          });
          res.write(zlib.gzipSync(Buffer.from("a".repeat(32_768))));
          setTimeout(() => {
            if (!res.destroyed) res.end();
          }, 3000).unref();
          break;
        case "/slow-body":
          res.writeHead(200, { "content-type": "text/plain" });
          res.write("first-chunk\n");
          setTimeout(() => {
            if (!res.destroyed) {
              res.end("too late");
            }
          }, 3000).unref();
          break;
        case "/slow":
          setTimeout(() => {
            if (!res.destroyed) {
              res.writeHead(200, { "content-type": "text/plain" });
              res.end("too late");
            }
          }, 3000).unref();
          break;
        default:
          res.writeHead(404, "Not Found", { "content-type": "text/plain" });
          res.end("missing");
      }
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = server.address().port;

    // Only remap our synthetic public-looking hostname; real IPs/localhost still go through SSRF checks.
    tool = createWebFetchToolDefinition({
      maxDownloadBytes: 12_288,
      resolveHost: async (url, signal) => {
        if (url.hostname === "public.example.test") {
          return [{ address: "127.0.0.1", family: 4 }];
        }
        return resolveAndValidateHost(url, signal);
      },
    });
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  const urlFor = (path) => `http://public.example.test:${port}${path}`;

  it("fetches plain text cleanly without trailing-newline pagination bug", async () => {
    const res = await tool.execute("1", { url: urlFor("/plain") }, undefined, undefined);
    assert.equal(lastRequest.method, "GET");
    assert.match(lastRequest.accept, /^text\/markdown/u);
    assert.equal(res.details.status, 200);
    assert.equal(res.details.totalLines, 3);
    assert.equal(res.details.endLine, 3);
    assert.equal(res.details.truncated, false);
    assert.match(res.content[0].text, /alpha\nbeta\ngamma$/u);
  });

  it("decodes non-UTF-8 charsets (including UTF-16LE) and handles XHTML self-closing tags", async () => {
    const res = await tool.execute("2", { url: urlFor("/latin1") }, undefined, undefined);
    assert.match(res.content[0].text, /café$/u);

    const utf16 = await tool.execute("2b", { url: urlFor("/utf16") }, undefined, undefined);
    assert.match(utf16.content[0].text, /Hello UTF-16 world$/u);

    const xhtml = await tool.execute("2c", { url: urlFor("/xhtml") }, undefined, undefined);
    assert.match(xhtml.content[0].text, /Title: X\n\nKept$/u);
  });

  it("extracts HTML by default and returns raw HTML when raw=true", async () => {
    const extracted = await tool.execute("3", { url: urlFor("/html") }, undefined, undefined);
    assert.match(extracted.content[0].text, /Title: Hi\n\nBody$/u);
    assert.equal(extracted.details.extractedHtml, true);

    const raw = await tool.execute("4", { url: urlFor("/html"), raw: true }, undefined, undefined);
    assert.match(raw.content[0].text, /<html><head><title>Hi<\/title>/u);
    assert.equal(raw.details.extractedHtml, false);
  });

  it("decompresses gzip and brotli, and handles empty gzip responses cleanly", async () => {
    const gz = await tool.execute("5", { url: urlFor("/gzip") }, undefined, undefined);
    assert.match(gz.content[0].text, /compressed hello$/u);

    const br = await tool.execute("6", { url: urlFor("/br") }, undefined, undefined);
    assert.match(br.content[0].text, /brotli hello$/u);

    const emptyGz = await tool.execute("7", { url: urlFor("/empty-gzip") }, undefined, undefined);
    assert.equal(emptyGz.details.totalLines, 0);
    assert.equal(emptyGz.details.status, 200);
  });

  it("rejects unsupported and stacked Content-Encoding with descriptive errors", async () => {
    await assert.rejects(
      () => tool.execute("8", { url: urlFor("/unsupported-encoding") }, undefined, undefined),
      /Unsupported Content-Encoding "zstd"/u,
    );
    await assert.rejects(
      () => tool.execute("9", { url: urlFor("/stacked-encoding") }, undefined, undefined),
      /Unsupported Content-Encoding "gzip, br"/u,
    );
  });

  it("follows valid redirects and blocks redirects to loopback/localhost or bad Location", async () => {
    const ok = await tool.execute("10", { url: urlFor("/redirect-ok") }, undefined, undefined);
    assert.equal(ok.details.finalUrl, urlFor("/plain"));

    await assert.rejects(
      () => tool.execute("11", { url: urlFor("/redirect-ssrf") }, undefined, undefined),
      /Blocked non-public IP address: 127\.0\.0\.1/u,
    );
    await assert.rejects(
      () => tool.execute("12", { url: urlFor("/redirect-localhost") }, undefined, undefined),
      /Blocked local\/private hostname: localhost/u,
    );
    await assert.rejects(
      () => tool.execute("13", { url: urlFor("/redirect-bad-location") }, undefined, undefined),
      /Invalid redirect Location/u,
    );
    await assert.rejects(
      () => tool.execute("14", { url: urlFor("/redirect-loop") }, undefined, undefined),
      /Too many redirects/u,
    );
  });

  it("rejects binary content types and NUL-byte payloads anywhere in the buffer", async () => {
    await assert.rejects(
      () => tool.execute("15", { url: urlFor("/binary-type") }, undefined, undefined),
      /Refusing to read binary content type "application\/pdf"/u,
    );
    await assert.rejects(
      () => tool.execute("16", { url: urlFor("/binary-nul") }, undefined, undefined),
      /Refusing to return binary response/u,
    );
    await assert.rejects(
      () => tool.execute("16b", { url: urlFor("/binary-late-nul") }, undefined, undefined),
      /Refusing to return binary response/u,
    );
  });

  it("strips ANSI/OSC control sequences from plain, HTML-entity, and HTTP error responses", async () => {
    const ok = await tool.execute("16c", { url: urlFor("/ansi-body") }, undefined, undefined);
    assert.match(ok.content[0].text, /safe spoof end$/u);
    assert.doesNotMatch(ok.content[0].text, /\u001b|\u0007/u);

    const html = await tool.execute("16c2", { url: urlFor("/ansi-html") }, undefined, undefined);
    assert.doesNotMatch(html.content[0].text, /\u001b|\u0007/u);
    assert.match(html.content[0].text, /Body \[31mhi\[0m/u);

    await assert.rejects(
      () => tool.execute("16d", { url: urlFor("/ansi-error") }, undefined, undefined),
      (err) => {
        assert.match(err.message, /HTTP 500 Internal Server Error/u);
        assert.match(err.message, /bad error/u);
        assert.doesNotMatch(err.message, /\u001b|\u0007/u);
        return true;
      },
    );
  });

  it("rejects premature socket closure (plain and early-ending gzip) and HTTP 101 upgrades", async () => {
    await assert.rejects(
      () => tool.execute("16e", { url: urlFor("/premature-close") }, undefined, undefined),
      /terminated prematurely|aborted|ECONNRESET/iu,
    );

    await assert.rejects(
      () => tool.execute("16e2", { url: urlFor("/gzip-premature-close") }, undefined, undefined),
      /terminated prematurely|aborted|ECONNRESET/iu,
    );

    const upgradeStart = Date.now();
    await assert.rejects(
      () => tool.execute("16e3", { url: urlFor("/upgrade"), timeout_ms: 5000 }, undefined, undefined),
      /upgrade|closed before HTTP response/iu,
    );
    assert.ok(Date.now() - upgradeStart < 2000, "HTTP 101 upgrade must fail promptly without hanging");
  });

  it("redacts sensitive query params across updates, headers, details, redirects, and errors", async () => {
    const updates = [];
    const res = await tool.execute(
      "16f",
      { url: urlFor("/redirect-secret?api_key=initialsecret") },
      undefined,
      (u) => updates.push(u.content[0].text),
    );
    assert.equal(updates.length, 1);
    assert.doesNotMatch(updates[0], /initialsecret/u);
    assert.doesNotMatch(res.content[0].text, /initialsecret|topsecret123/u);
    assert.doesNotMatch(res.details.url, /initialsecret/u);
    assert.doesNotMatch(res.details.finalUrl, /topsecret123/u);
    assert.match(res.details.finalUrl, /tab=1/u);

    await assert.rejects(
      () => tool.execute("16g", { url: urlFor("/missing?token=errsecret") }, undefined, undefined),
      (err) => {
        assert.match(err.message, /HTTP 404/u);
        assert.doesNotMatch(err.message, /errsecret/u);
        return true;
      },
    );
  });

  it("preserves HTTP status and URL even when error body decompression fails", async () => {
    await assert.rejects(
      () => tool.execute("17", { url: urlFor("/error-corrupt-gzip") }, undefined, undefined),
      /HTTP 502 Bad Gateway for http:\/\/public\.example\.test:/u,
    );
  });

  it("enforces both decompressed and raw compressed download caps while preserving the decoded prefix", async () => {
    const res = await tool.execute("18", { url: urlFor("/huge-decompressed") }, undefined, undefined);
    assert.equal(res.details.downloadTruncated, true);
    assert.match(res.content[0].text, /Download capped at 12\.0KB/u);
    assert.match(res.content[0].text, /aaaa/u);

    assert.ok(hugeRawPlain.length < 12 * 1024, "fixture decoded length must stay under cap");
    assert.ok(hugeRawCompressed.length > 12 * 1024, "fixture raw compressed length must exceed cap");
    const rawRes = await tool.execute(
      "18b",
      { url: urlFor("/huge-raw-compressed") },
      undefined,
      undefined,
    );
    assert.equal(rawRes.details.downloadTruncated, true);
    assert.match(rawRes.content[0].text, /Download capped at 12\.0KB/u);
    assert.match(rawRes.content[0].text, /RAW_CAP_PREFIX_OK/u);
  });

  it("aborts slow responses when timeout_ms elapses", async () => {
    await assert.rejects(
      () => tool.execute("19", { url: urlFor("/slow"), timeout_ms: 1000 }, undefined, undefined),
      /timed out/u,
    );
    await assert.rejects(
      () => tool.execute("20", { url: urlFor("/slow-body"), timeout_ms: 1000 }, undefined, undefined),
      /timed out/u,
    );
  });

  it("handles exact download cap without false truncation and rejects corrupt/truncated 200 gzip", async () => {
    const exact = await tool.execute("21", { url: urlFor("/exact-cap") }, undefined, undefined);
    assert.equal(exact.details.downloadTruncated, false);
    assert.doesNotMatch(exact.content[0].text, /Download capped/u);

    await assert.rejects(
      () => tool.execute("22", { url: urlFor("/corrupt-gzip-200") }, undefined, undefined),
      /incorrect header check/u,
    );
    await assert.rejects(
      () => tool.execute("23", { url: urlFor("/truncated-gzip-200") }, undefined, undefined),
      /unexpected end of file/u,
    );
    await assert.rejects(
      () => tool.execute("24", { url: urlFor("/corrupt-huge-gzip") }, undefined, undefined),
      /incorrect header check/u,
    );
    await assert.rejects(
      () =>
        tool.execute(
          "24b",
          { url: urlFor("/corrupt-gzip-then-stall"), timeout_ms: 1000 },
          undefined,
          undefined,
        ),
      /incorrect header check/u,
    );

    const bomb = await tool.execute(
      "25",
      { url: urlFor("/bomb-then-stall"), timeout_ms: 1000 },
      undefined,
      undefined,
    );
    assert.equal(bomb.details.downloadTruncated, true);
    assert.match(bomb.content[0].text, /Download capped at 12\.0KB/u);
  });
});
