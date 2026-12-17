// Cloudflare Worker with Static Assets
// Serves static study hub files at the edge and handles POST /api/run (C gcc via Wandbox)

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

function buildCombinedCSource(preamble, userCode, tests) {
  const testBlocks = tests
    .map((t, idx) => {
      const snippet = String(t.code || "");
      return [
        `    printf("\\n<<ST_T_${idx}_S>>\\n"); fflush(stdout);`,
        `    {`,
        `        ${snippet}`,
        `    }`,
        `    printf("\\n<<ST_T_${idx}_E>>\\n"); fflush(stdout);`,
      ].join("\n");
    })
    .join("\n");

  return [
    String(preamble || ""),
    "#include <stdio.h>",
    "#include <stdlib.h>",
    "#include <string.h>",
    "#include <stdbool.h>",
    "#include <stdint.h>",
    "#include <math.h>",
    "",
    String(userCode || ""),
    "",
    "int main(void) {",
    testBlocks,
    "    return 0;",
    "}",
    "",
  ].join("\n");
}

async function compileOnWandbox(source) {
  const compilers = ["gcc-head-c", "gcc-13.2.0-c", "gcc-12.3.0-c"];
  let lastErr = "Service de compilation indisponible.";

  for (const compiler of compilers) {
    const resp = await fetch("https://wandbox.org/api/compile.json", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: source,
        compiler,
        options: "warning,c11",
        "compiler-option-raw": "-O1\n-lm",
      }),
    });

    if (resp.ok) {
      return await resp.json();
    }
    lastErr = `Wandbox HTTP ${resp.status} (${compiler})`;
    if (resp.status >= 500) break;
  }

  throw new Error(lastErr);
}

async function handleApiRun(request) {
  try {
    const payload = await request.json();
    const language = String(payload?.language || "c").toLowerCase();
    if (language !== "c") {
      return jsonResponse(
        { ok: false, compileError: `Langage non supporté : ${language}`, results: [] },
        400
      );
    }

    const code = String(payload?.code || "");
    const preamble = String(payload?.preamble || "");
    const tests = Array.isArray(payload?.tests) ? payload.tests : [];

    if (code.length > 40000) {
      return jsonResponse({ ok: false, compileError: "Code trop volumineux (> 40 Ko).", results: [] }, 400);
    }
    if (!tests.length || tests.length > 25) {
      return jsonResponse({ ok: false, compileError: "Liste de tests invalide (1 à 25 tests).", results: [] }, 400);
    }

    const source = buildCombinedCSource(preamble, code, tests);
    const wb = await compileOnWandbox(source);

    const out = String(wb.program_output || "");
    const compErr = String(wb.compiler_error || wb.compiler_message || "").trim();
    const hasAnyMarker = out.includes("<<ST_T_0_S>>");

    if (!hasAnyMarker && (compErr || String(wb.status) !== "0")) {
      return jsonResponse({
        ok: false,
        compileError: compErr || String(wb.program_error || wb.signal || "Erreur de compilation / exécution"),
        results: [],
      });
    }

    const results = tests.map((t, idx) => {
      const startTag = `<<ST_T_${idx}_S>>`;
      const endTag = `<<ST_T_${idx}_E>>`;
      const sPos = out.indexOf(startTag);
      const ePos = sPos >= 0 ? out.indexOf(endTag, sPos + startTag.length) : -1;
      const expected = String(t.expected ?? "").trim();
      const label = String(t.label || t.code || `Test ${idx + 1}`);

      if (sPos === -1 || ePos === -1) {
        const sigNote = wb.signal ? `Signal ${wb.signal}` : "Exécution interrompue (crash / segfault)";
        return { test: label, expected, got: `[${sigNote}]`, pass: false };
      }

      const got = out.slice(sPos + startTag.length, ePos).trim();
      return { test: label, expected, got, pass: got === expected };
    });

    return jsonResponse({
      ok: results.every((r) => r.pass),
      compileError: null,
      results,
    });
  } catch (err) {
    return jsonResponse(
      { ok: false, error: err?.message || "Erreur serveur", compileError: null, results: [] },
      502
    );
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return jsonResponse({ ok: true, service: "study-worker" });
    }

    if (url.pathname === "/api/run") {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      if (request.method === "POST") {
        return handleApiRun(request);
      }
      return jsonResponse({ ok: false, error: "Method not allowed" }, 405);
    }

    return env.ASSETS.fetch(request);
  },
};
