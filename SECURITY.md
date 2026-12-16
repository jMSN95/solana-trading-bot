# Security

- No private key, API key or token is stored in this repository. Configuration comes from a local `.env` file (see `.env.example`).
- The live executor reads the wallet keypair from a file **outside** the project folder and refuses to start otherwise.
- API keys are masked in every log line.
- To report a security issue, open a private advisory on GitHub.
