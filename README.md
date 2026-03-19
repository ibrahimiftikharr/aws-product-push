# Shopify CSV Uploader (JavaScript)

This project uploads grouped products from CSV to Shopify using GraphQL Admin API.

## What this uploader does

- Groups rows by Family Identifier into one Shopify product.
- Uses GraphQL Admin API only.
- Adds tags from tag1, tag2, tag3, and tag4.
- Pushes supplier at product level and variant metafield level.
- Creates variant families only when a product has 2 or more variants.
- For single-variant families, updates Shopify default variant instead of creating extra variants.
- Uploads product media and links media to variants.
- Uses handle checks to avoid duplicate creation.

## Project files

- upload_shopify_graphql.js: main uploader script
- Stripped Rows.csv: input data file
- .env: local secrets and runtime configuration (ignored by git)
- .env.example: safe template for shared config
- package.json: Node package and scripts

## Local setup (Windows, macOS, Linux)

1. Install Node.js 20+.
2. Open terminal in project folder.
3. Install dependencies:

   npm install

4. Ensure .env exists and has valid credentials.
5. Run uploader:

   npm run upload

You can also override .env values from CLI:

npm run upload -- --csv "Stripped Rows.csv" --store "https://your-store.myshopify.com" --token "shpat_xxx"

## Environment variables

Required:

- SHOPIFY_STORE
- SHOPIFY_ADMIN_TOKEN

Optional:

- SHOPIFY_API_VERSION (default: 2026-01)
- CSV_PATH (default: Stripped Rows.csv)
- REQUEST_TIMEOUT_MS (default: 90000)
- LIMIT (default: 0, means no limit)
- FAMILIES (comma-separated family identifiers)

## GitHub workflow

1. Initialize git (if not already):

   git init

2. Stage all files:

   git add .

3. Check staged files (confirm .env is not included):

   git status

4. Commit:

   git commit -m "Initial JavaScript Shopify uploader"

5. Create an empty GitHub repository.
6. Add remote and push:

   git remote add origin https://github.com/<your-user>/<your-repo>.git
   git branch -M main
   git push -u origin main

## Deploy and run on AWS EC2

### 1) Launch EC2

- Launch Ubuntu 22.04/24.04 instance.
- Attach an IAM role only if needed for other AWS resources.
- Security group: allow SSH (22) from your IP.

### 2) Connect to EC2

From your local machine:

ssh -i /path/to/key.pem ubuntu@<EC2_PUBLIC_IP>

### 3) Install Node.js and git on EC2

sudo apt update
sudo apt install -y git curl
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node -v
npm -v

### 4) Clone your repository

git clone https://github.com/<your-user>/<your-repo>.git
cd <your-repo>

### 5) Install dependencies

npm ci

### 6) Create .env on EC2

cp .env.example .env
nano .env

Fill in real values, especially SHOPIFY_STORE and SHOPIFY_ADMIN_TOKEN.

### 7) Add your CSV file

Option A: commit CSV to repo (if allowed by your policy).
Option B: upload CSV via scp:

scp -i /path/to/key.pem "Stripped Rows.csv" ubuntu@<EC2_PUBLIC_IP>:/home/ubuntu/<your-repo>/

### 8) Run uploader

npm run upload

Optional filters:

npm run upload -- --limit 2
npm run upload -- --families BS1,BS12

### 9) Keep logs in a file

npm run upload | tee upload.log

## Security notes

- Never commit .env. This project already ignores it.
- Rotate Shopify token periodically.
- Prefer creating a dedicated private app token with minimum required scopes.

## Troubleshooting

- Missing required column: verify CSV headers include all required fields.
- 429 rate limit: script already retries; run again if needed.
- Existing handles skipped: expected behavior for idempotent re-runs.
