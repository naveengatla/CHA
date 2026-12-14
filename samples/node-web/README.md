Sample for CHA end-to-end checks: a dependency-free Node.js web server on port 3000 with `/healthz`.
The Dockerfile is deliberately the common single-stage form (full `node:22`, root user, `npm start`).
