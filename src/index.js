async function fetchWithRetry(url, options, maxRetries = 2) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);

    try {
      const response = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(timer);

      if (response.status === 401 || response.status === 403) {
        return response;
      }
      if ((response.status === 429 || response.status >= 500) && attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        continue;
      }
      return response;
    } catch (err) {
      clearTimeout(timer);
      if (attempt === maxRetries) throw err;
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const iwawBase = env.IWAW_BASE_URL || "https://iwaw.my.id";
    const jereBase = env.JERE_BASE_URL || "https://jerexd.my.id";

    // 1. POST /api/chat -> IWAW AI POST /chat
    if (url.pathname === "/api/chat" && request.method === "POST") {
      if (!env.IWAW_API_KEY) {
        return Response.json(
          { error: "Konfigurasi server (IWAW_API_KEY) belum diatur." },
          { status: 503 }
        );
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: "Format JSON tidak valid." }, { status: 400 });
      }

      const text = typeof body?.text === "string" ? body.text.trim() : "";
      const session = typeof body?.session === "string" ? body.session.trim() : "";

      if (!text || text.length > 4000) {
        return Response.json({ error: "Pesan kosong atau terlalu panjang." }, { status: 400 });
      }
      if (!session || session.length < 8 || session.length > 128) {
        return Response.json({ error: "Session ID tidak valid." }, { status: 400 });
      }

      try {
        const upstream = await fetchWithRetry(`${iwawBase}/chat`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-API-Key": env.IWAW_API_KEY,
          },
          body: JSON.stringify({ text, session }),
        });

        if (!upstream.ok) {
          const contentType = upstream.headers.get("content-type") || "";
          if (contentType.includes("application/json")) {
            await upstream.json().catch(() => null);
          } else {
            await upstream.text().catch(() => null);
          }

          const errorMap = {
            401: "API key IWAW tidak valid atau tidak aktif.",
            403: "Akses ditolak oleh layanan AI.",
            429: "Terlalu banyak permintaan. Coba beberapa saat lagi.",
            502: "Layanan upstream AI sedang bermasalah.",
            503: "Layanan AI sedang dalam pemeliharaan.",
          };

          return Response.json(
            { error: errorMap[upstream.status] || `Gagal memproses (HTTP ${upstream.status}).` },
            { status: upstream.status }
          );
        }

        const answer = (await upstream.text()).trim();
        return new Response(answer, {
          status: 200,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      } catch {
        return Response.json(
          { error: "Koneksi ke server AI terputus atau timeout." },
          { status: 504 }
        );
      }
    }

    // 2. GET /api/health -> IWAW AI GET /health
    if (url.pathname === "/api/health" && request.method === "GET") {
      try {
        const upstream = await fetchWithRetry(`${iwawBase}/health`, { method: "GET" }, 1);
        return Response.json({ ok: upstream.ok, status: upstream.status });
      } catch {
        return Response.json({ ok: false, status: 503 }, { status: 503 });
      }
    }

    // 3. GET /api/tools/sms -> JERE-API /api/tools/receivesms
    if (url.pathname === "/api/tools/sms" && request.method === "GET") {
      if (!env.JERE_API_KEY) {
        return Response.json(
          { status: false, error: "Secret JERE_API_KEY belum diatur di Cloudflare." },
          { status: 503 }
        );
      }

      const targetUrl = new URL(`${jereBase}/api/tools/receivesms`);
      targetUrl.searchParams.set("apikey", env.JERE_API_KEY);

      const action = url.searchParams.get("action");
      const number = url.searchParams.get("number");
      if (action) targetUrl.searchParams.set("action", action);
      if (number) targetUrl.searchParams.set("number", number);

      try {
        const upstream = await fetchWithRetry(targetUrl.toString(), { method: "GET" }, 1);
        const data = await upstream.json();
        return Response.json(data, { status: upstream.status });
      } catch {
        return Response.json(
          { status: false, error: "Gagal mengambil data Receive SMS." },
          { status: 502 }
        );
      }
    }

    // 4. GET /api/tools/movie-search -> JERE-API /api/movie/moviebox_search
    if (url.pathname === "/api/tools/movie-search" && request.method === "GET") {
      if (!env.JERE_API_KEY) {
        return Response.json(
          { status: false, error: "Secret JERE_API_KEY belum diatur di Cloudflare." },
          { status: 503 }
        );
      }

      const query = (url.searchParams.get("query") || "").trim();
      if (!query) {
        return Response.json(
          { status: false, error: "Parameter query wajib diisi!" },
          { status: 400 }
        );
      }

      const targetUrl = new URL(`${jereBase}/api/movie/moviebox_search`);
      targetUrl.searchParams.set("apikey", env.JERE_API_KEY);
      targetUrl.searchParams.set("query", query);

      try {
        const upstream = await fetchWithRetry(targetUrl.toString(), { method: "GET" }, 1);
        const data = await upstream.json();
        return Response.json(data, { status: upstream.status });
      } catch {
        return Response.json(
          { status: false, error: "Gagal mencari film di MovieBox." },
          { status: 502 }
        );
      }
    }

    // 5. GET /api/tools/movie-stream -> JERE-API /api/movie/moviebox_stream
    if (url.pathname === "/api/tools/movie-stream" && request.method === "GET") {
      if (!env.JERE_API_KEY) {
        return Response.json(
          { status: false, error: "Secret JERE_API_KEY belum diatur di Cloudflare." },
          { status: 503 }
        );
      }

      const subjectId = (url.searchParams.get("subjectId") || "").trim();
      const path = (url.searchParams.get("path") || "").trim();
      if (!subjectId || !path) {
        return Response.json(
          { status: false, error: "Parameter subjectId dan path wajib diisi!" },
          { status: 400 }
        );
      }

      const targetUrl = new URL(`${jereBase}/api/movie/moviebox_stream`);
      targetUrl.searchParams.set("apikey", env.JERE_API_KEY);
      targetUrl.searchParams.set("subjectId", subjectId);
      targetUrl.searchParams.set("path", path);

      try {
        const upstream = await fetchWithRetry(targetUrl.toString(), { method: "GET" }, 1);
        const data = await upstream.json();
        return Response.json(data, { status: upstream.status });
      } catch {
        return Response.json(
          { status: false, error: "Gagal mengambil stream MovieBox." },
          { status: 502 }
        );
      }
    }

    // 6. GET /api/tools/downloader -> JERE-API All-in-One Downloader
    if (url.pathname === "/api/tools/downloader" && request.method === "GET") {
      if (!env.JERE_API_KEY) {
        return Response.json(
          { status: false, error: "Secret JERE_API_KEY belum diatur di Cloudflare." },
          { status: 503 }
        );
      }

      const mediaUrl = (url.searchParams.get("url") || "").trim();
      const platform = (url.searchParams.get("platform") || "auto").toLowerCase();
      if (!mediaUrl) {
        return Response.json(
          { status: false, error: "Parameter url wajib diisi!" },
          { status: 400 }
        );
      }

      let detected = platform;
      if (detected === "auto") {
        const lower = mediaUrl.toLowerCase();
        if (lower.includes("tiktok.com")) detected = "tiktok";
        else if (lower.includes("instagram.com")) detected = "instagram";
        else if (lower.includes("youtube.com") || lower.includes("youtu.be")) detected = "ytmp4";
        else if (lower.includes("facebook.com") || lower.includes("fb.watch")) detected = "facebook";
        else if (lower.includes("spotify.com")) detected = "spotify";
        else detected = "tiktok";
      }

      const endpointMap = {
        tiktok: "/api/downloader/tiktok",
        instagram: "/api/downloader/instagram",
        ytmp4: "/api/downloader/ytmp4",
        ytmp3: "/api/downloader/ytmp3",
        facebook: "/api/downloader/facebook",
        spotify: "/api/downloader/spotify",
      };

      const targetPath = endpointMap[detected] || "/api/downloader/tiktok";
      const targetUrl = new URL(`${jereBase}${targetPath}`);
      targetUrl.searchParams.set("apikey", env.JERE_API_KEY);
      targetUrl.searchParams.set("url", mediaUrl);

      try {
        const upstream = await fetchWithRetry(targetUrl.toString(), { method: "GET" }, 1);
        const data = await upstream.json();
        return Response.json(data, { status: upstream.status });
      } catch {
        return Response.json(
          { status: false, error: "Gagal memproses tautan downloader." },
          { status: 502 }
        );
      }
    }

    // 7. Sajikan file statis dari folder public/
    return env.ASSETS.fetch(request);
  },
};
