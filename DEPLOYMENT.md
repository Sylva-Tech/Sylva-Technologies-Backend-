# Sylva Technologies deployment

This repository contains the canonical Node.js backend at the repository root and the Vite frontend under `Frontend/`.

## Backend (Render)

The backend service must use the **repository root** as its Root Directory. In Render, leave Root Directory blank.

- Repository: `Sylva-Tech/Sylva-Technologies-Backend-`
- Branch: `main`
- Root Directory: blank (repository root)
- Build Command: `npm install`
- Start Command: `npm start`
- Node.js: `>=24.22.1 <25` (see `.node-version` and `package.json`)

Use the root-level `.env.example` as the environment-variable reference. Configure private values in Render's Environment settings; never commit `.env` or production secrets.

After deployment, verify `GET /api/health` at the production API domain. The local Sylva AI worker is started separately on the trusted Windows machine with `npm run worker:sylva-ai`; configure its local environment from `.env.sylva-ai-worker.example` and keep its shared worker secret identical to the Render value. Do not run the local worker on Render.

## Frontend

The Vite application is in `Frontend/` and is deployed separately to Vercel.

1. Copy `Frontend/.env.example` to `Frontend/.env.local`.
2. Set `VITE_API_BASE_URL` to the deployed backend API URL, including `/api`.
3. Set only public `VITE_*` values in the frontend environment.
4. Run frontend install/build commands from `Frontend/` and deploy its generated `dist` directory.
5. Configure SPA fallback/rewrite rules so browser routes such as `/product/...` serve `index.html`.

## Repository structure

```text
Sylva-Technologies-Backend-/
├── config/
├── middleware/
├── models/
├── routes/
├── scripts/
├── services/
├── tests/
├── utils/
├── workers/
├── Frontend/
├── app.js
├── server.js
├── package.json
└── package-lock.json
```

There is one backend application: the repository root. Do not deploy or run a nested `Backend/` directory.

## API and CORS

The frontend reads `VITE_API_BASE_URL`. The backend accepts configured frontend origins through `CLIENT_URL`. Set `CLIENT_URL` to a comma-separated list of exact allowed origins without trailing slashes.

## Security

Keep `.env`, `.env.local`, `node_modules`, and build output out of Git. The frontend receives public `VITE_*` values only; database, JWT, email, AI worker, and cloud credentials remain server-side.
