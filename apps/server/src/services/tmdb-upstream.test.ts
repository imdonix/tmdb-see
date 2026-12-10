import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { clearChallengeCookies, requestTmdb } from "./tmdb-upstream";

const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(() => {
  clearChallengeCookies();
  for (const server of servers.splice(0)) server.stop(true);
});

function serve(handler: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ port: 0, fetch: handler });
  servers.push(server);
  return server;
}

function challengePage(salt: string, challenge: string, max: number): string {
  const attributes =
    `data-salt="${salt}" data-challenge="${challenge}" data-signature="sig" data-max="${max}"`;
  return `<html><body ${attributes}>
<h2>Checking your browser...</h2>
<script>new XMLHttpRequest().open("GET", "/__gateway/challenge?salt=x");</script>
<!--${"padding ".repeat(100)}-->
</body></html>`;
}

function solvedNumber(): number {
  return 4242;
}

function digest(salt: string, number: number): string {
  return createHash("sha256").update(salt).update(String(number)).digest("hex");
}

describe("TMDB gateway challenge", () => {
  test("solves the proof of work and replays the pass cookie", async () => {
    const salt = "1700000000.deadbeef";
    const challenge = digest(salt, solvedNumber());
    let submissions = 0;
    let pages = 0;

    const server = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/__gateway/challenge") {
        submissions += 1;
        expect(url.searchParams.get("salt")).toBe(salt);
        expect(url.searchParams.get("challenge")).toBe(challenge);
        expect(url.searchParams.get("signature")).toBe("sig");
        expect(url.searchParams.get("number")).toBe(String(solvedNumber()));
        expect(request.headers.get("cookie") ?? "").toContain("t=marker");
        expect(request.headers.get("sec-fetch-site")).toBe("same-origin");
        expect(request.headers.get("sec-fetch-mode")).toBe("cors");
        expect(request.headers.get("sec-fetch-dest")).toBe("empty");
        return Response.json({ cookie: "pass", token: "secret", max_age: 3600 });
      }
      pages += 1;
      if (!(request.headers.get("cookie") ?? "").includes("pass=secret")) {
        return new Response(challengePage(salt, challenge, 1_000_000), {
          status: 403,
          headers: { "content-type": "text/html", "set-cookie": "t=marker; Path=/" },
        });
      }
      return new Response("<html><body>movie page</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    });

    const result = await requestTmdb(
      new Request("http://see.local/movie/550"),
      `${server.url}movie/550`,
    );

    expect(result.status).toBe(200);
    expect(new TextDecoder().decode(result.body)).toContain("movie page");
    expect(submissions).toBe(1);
    expect(pages).toBe(2);
  });

  test("shares one solve between concurrent requests", async () => {
    const salt = "1700000001.cafebabe";
    const challenge = digest(salt, solvedNumber());
    let submissions = 0;

    const server = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/__gateway/challenge") {
        submissions += 1;
        return Response.json({ cookie: "pass", token: "shared", max_age: 3600 });
      }
      if (!(request.headers.get("cookie") ?? "").includes("pass=shared")) {
        return new Response(challengePage(salt, challenge, 1_000_000), {
          status: 403,
          headers: { "content-type": "text/html" },
        });
      }
      return new Response("<html><body>ok</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    });

    const results = await Promise.all(
      [0, 1, 2, 3].map((index) =>
        requestTmdb(new Request(`http://see.local/movie/${index}`), `${server.url}movie/${index}`),
      ),
    );

    expect(results.map((result) => result.status)).toEqual([200, 200, 200, 200]);
    expect(submissions).toBe(1);
  });

  test("returns the challenge page when the gateway rejects the solution", async () => {
    const salt = "1700000002.badf00d";
    const challenge = digest(salt, solvedNumber());

    const server = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/__gateway/challenge") {
        return new Response("nope", { status: 403 });
      }
      return new Response(challengePage(salt, challenge, 1_000_000), {
        status: 403,
        headers: { "content-type": "text/html" },
      });
    });

    const result = await requestTmdb(
      new Request("http://see.local/movie/12"),
      `${server.url}movie/12`,
    );

    expect(result.status).toBe(403);
    expect(new TextDecoder().decode(result.body)).toContain("data-challenge");
  });
});
