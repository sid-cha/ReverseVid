const http = require("http");

const port = Number(process.env.PORT || 3000);
const base = `http://127.0.0.1:${port}`;

function request(path) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${base}${path}`, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.setTimeout(3000, () => {
      req.destroy(new Error("request timed out"));
    });
  });
}

(async () => {
  const home = await request("/");
  if (home.status !== 200 || !home.body.includes("Video Conference MVP")) {
    throw new Error("home page smoke check failed");
  }

  const health = await request("/api/health");
  if (health.status !== 200 || !health.body.includes("ok")) {
    throw new Error("health check failed");
  }

  console.log("smoke checks passed");
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
