#!/usr/bin/env node
/**
 * Academic PDF Downloader — bypasses publisher anti-bot protections.
 *
 * Uses Node.js native http/https to:
 * 1. Bypass system proxy (which may be blocked for foreign academic sites)
 * 2. Handle cookie-based auth redirect chains (e.g., Springer IDP)
 * 3. Download the actual PDF
 *
 * Usage:
 *   node download.js <doi|url|pmid> [output.pdf]
 *   node download.js 10.1186/s13075-026-03828-4 paper.pdf
 *   node download.js https://link.springer.com/article/10.1186/...
 *   node download.js 42143348
 *
 * Env vars:
 *   PDF_OUTPUT_DIR — default output directory (falls back to current dir)
 */
'use strict';

const https = require('node:https');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

// ── HTTP client with cookie jar & redirect following ──────────────────────

function fetchWithCookies(startUrl, opts) {
  opts = opts || {};
  const initHeaders = opts.headers || {};
  const timeout = opts.timeout || 30000;
  const maxRedirects = opts.maxRedirects || 10;

  return new Promise(function (resolve, reject) {
    var url = startUrl;
    var jar = initHeaders.Cookie || '';
    var remain = maxRedirects;

    function go(currentUrl) {
      var u = new URL(currentUrl);
      var mod = u.protocol === 'https:' ? https : http;
      var reqHeaders = {};
      for (var k in initHeaders) reqHeaders[k] = initHeaders[k];
      if (jar) reqHeaders.Cookie = jar;

      var req = mod.request(u, {
        method: 'GET',
        headers: reqHeaders,
        timeout: timeout,
      }, function (res) {
        // Collect set-cookie headers
        var setCookie = res.headers['set-cookie'] || [];
        for (var i = 0; i < setCookie.length; i++) {
          var v = setCookie[i].split(';')[0];
          jar = jar ? jar + '; ' + v : v;
        }

        var chunks = [];
        res.on('data', function (c) { chunks.push(c); });
        res.on('end', function () {
          var body = Buffer.concat(chunks);
          var redirCodes = { 301: 1, 302: 1, 303: 1, 307: 1, 308: 1 };

          if (redirCodes[res.statusCode] && res.headers.location && remain > 0) {
            var next = new URL(res.headers.location, currentUrl).href;
            remain--;
            return go(next);
          }

          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: body,
            cookies: jar,
            finalUrl: currentUrl,
          });
        });
      });

      req.on('error', reject);
      req.on('timeout', function () {
        req.destroy();
        reject(new Error('Request timeout after ' + timeout + 'ms'));
      });
      req.end();
    }

    go(url);
  });
}

// ── Publisher-specific resolvers ──────────────────────────────────────────

var PUBLISHERS = [
  {
    name: 'springer',
    test: function (url) {
      return /springer\.com|biomedcentral\.com|nature\.com/.test(url.hostname);
    },
    getPdfUrl: async function (articleUrl, cookies, ua) {
      var htmlRes = await fetchWithCookies(articleUrl, {
        headers: {
          'User-Agent': ua,
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'en-US,en;q=0.9',
          Cookie: cookies,
        },
      });
      var html = htmlRes.body.toString('utf-8');

      // Strategy 1: look for download link in page
      var dlMatch = html.match(
        /href="(\/content\/pdf\/[^"]+_reference\.pdf)"/
      );
      if (dlMatch) {
        return new URL(dlMatch[1], 'https://link.springer.com').href;
      }

      // Strategy 2: construct from DOI
      var doiMatch = html.match(/10\.\d{4,}\/[^\s"<>]+/);
      if (doiMatch) {
        return 'https://link.springer.com/content/pdf/' + doiMatch[0] + '_reference.pdf';
      }

      return null;
    },
  },
  {
    name: 'generic',
    test: function () { return true; },
    getPdfUrl: async function (articleUrl) {
      return articleUrl;
    },
  },
];

// ── Main ──────────────────────────────────────────────────────────────────

async function resolveArticle(input) {
  if (/^https?:\/\//i.test(input)) {
    return input;
  }
  if (/^10\.\d{4,}\//.test(input)) {
    return 'https://doi.org/' + input;
  }
  // Assume PMID
  return 'https://pubmed.ncbi.nlm.nih.gov/' + input + '/';
}

async function download(input, outputPath) {
  var ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

  var articleUrl = await resolveArticle(input);
  console.error('→ Resolving: ' + input + ' → ' + articleUrl);

  // Step 1: visit article page — follows DOI redirects & IDP auth chain
  var res = await fetchWithCookies(articleUrl, {
    headers: {
      'User-Agent': ua,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });

  if (res.status !== 200) {
    throw new Error('Article page returned ' + res.status + ' at ' + res.finalUrl);
  }

  // Determine publisher from the FINAL URL (after DOI → publisher redirect)
  var finalHost = new URL(res.finalUrl).hostname;
  var publisher = PUBLISHERS.find(function (p) {
    try {
      return p.test({ hostname: finalHost });
    } catch (e) {
      return p.name === 'generic';
    }
  });

  var cookies = res.cookies;
  console.error('→ Auth OK, publisher: ' + publisher.name + ' (' + cookies.length + ' chars of cookies)');

  // Step 2: resolve PDF URL from the article page HTML
  var pdfUrl = await publisher.getPdfUrl(res.finalUrl, cookies, ua);
  if (!pdfUrl) {
    throw new Error('Could not find PDF download URL on the article page.');
  }
  console.error('→ PDF URL: ' + pdfUrl.substring(0, 80) + '...');

  // Step 3: download PDF
  res = await fetchWithCookies(pdfUrl, {
    headers: {
      'User-Agent': ua,
      Accept: 'application/pdf,text/html,*/*',
      Referer: res.finalUrl,
      Cookie: cookies,
    },
    timeout: 120000,
  });

  if (res.status === 200 && (res.headers['content-type'] || '').indexOf('pdf') !== -1) {
    fs.writeFileSync(outputPath, res.body);
    var sizeMB = (res.body.length / (1024 * 1024)).toFixed(1);
    var pages = (res.body.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;
    console.error('→ Saved: ' + outputPath + ' (' + sizeMB + ' MB, ~' + pages + ' pages)');
    return outputPath;
  }

  throw new Error(
    'PDF download failed: status ' + res.status +
    ', content-type: ' + (res.headers['content-type'] || 'none')
  );
}

// ── CLI ───────────────────────────────────────────────────────────────────

var input = process.argv[2];
var output = process.argv[3] || path.join(
  process.env.PDF_OUTPUT_DIR || process.cwd(),
  'paper.pdf'
);

if (!input) {
  console.error('Usage: node download.js <doi|url|pmid> [output.pdf]');
  process.exit(1);
}

download(input, output)
  .then(function (p) {
    console.log(p);
  })
  .catch(function (err) {
    console.error('ERROR: ' + err.message);
    process.exit(1);
  });
