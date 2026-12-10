# Sylva AI local Windows worker

This worker keeps Qwen inference on the Windows PC and sends only the completed catalogue draft to the Sylva API. Render no longer waits for a long Ollama request. Drafts remain in the admin review workflow and are never published automatically.

## One-time setup

1. Install Ollama on the Windows PC and make sure it is running.
2. In PowerShell, run: ollama pull qwen2.5:3b. Optionally run: ollama pull qwen2.5:1.5b.
3. Copy .env.sylva-ai-worker.example to .env.sylva-ai-worker.
4. Generate a long random secret in PowerShell:
   [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
   Put the same value in SYLVA_AI_REMOTE_WORKER_SECRET in the local .env.sylva-ai-worker file and in the Render backend environment. Never commit or paste this secret into chat.
5. Copy your Tavily API key into the local .env.sylva-ai-worker file. Keep this file private.
6. In the backend folder, run npm install if needed.
7. Start the worker with npm run worker:sylva-ai.

Keep the PC powered on, connected to the internet, and Ollama running while you want drafts generated. Leave the PowerShell window open. You can minimize it.

## Render setting

Add SYLVA_AI_REMOTE_WORKER_SECRET to the Render backend environment using exactly the same random value as the local file. Once that key exists, the Render-hosted polling worker automatically stays disabled and the secure local worker claims jobs instead. Restart/redeploy the Render service after saving the environment variable.

Do not add OLLAMA_BASE_URL to Render for this workflow. The local worker enforces localhost-only Ollama access.

## Troubleshooting

- Connection refused to 127.0.0.1:11434: start Ollama.
- TAVILY_API_KEY error: add the key to .env.sylva-ai-worker.
- Unauthorized worker: Render and local secret values do not match.
- If the PC sleeps or shuts down, queued drafts wait until it reconnects.
