#!/usr/bin/env node
"use strict";

/*
Upload grouped CSV products to Shopify using GraphQL Admin API (Node.js).

Key behavior:
- Groups rows by Family Identifier into one product with variants.
- Creates products via GraphQL only.
- Disables inventory tracking on variants.
- Uploads all product images and appends media to variants.
- Uses handle existence checks to avoid duplicate product creation.
- Supports tag1/tag2/tag3/tag4.
- For single-row families: updates Shopify default variant instead of creating extra variants.
*/

const fs = require("node:fs");
const path = require("node:path");
const { parse } = require("csv-parse/sync");
require("dotenv").config({ quiet: true });

function normalize(text) {
  return String(text || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function truthy(value) {
  return ["1", "true", "yes", "y"].includes(String(value || "").trim().toLowerCase());
}

function parseWeightLbs(rawWeight) {
  if (!rawWeight) {
    return null;
  }
  const m = String(rawWeight).match(/(\d+(?:\.\d+)?)/);
  if (!m) {
    return null;
  }
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

function scientificToPlain(value) {
  const v = String(value || "").trim();
  const m = v.match(/^([+-]?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/);
  if (!m) {
    return v;
  }

  const sign = m[1] || "";
  const intPart = m[2] || "0";
  const fracPart = m[3] || "";
  const exp = Number(m[4]);

  if (!Number.isFinite(exp)) {
    return v;
  }

  const digits = intPart + fracPart;
  const decimalIndex = intPart.length + exp;

  let plain;
  if (decimalIndex <= 0) {
    plain = `0.${"0".repeat(Math.abs(decimalIndex))}${digits}`;
  } else if (decimalIndex >= digits.length) {
    plain = `${digits}${"0".repeat(decimalIndex - digits.length)}`;
  } else {
    plain = `${digits.slice(0, decimalIndex)}.${digits.slice(decimalIndex)}`;
  }

  if (plain.includes(".")) {
    plain = plain.replace(/0+$/, "").replace(/\.$/, "");
  }
  return `${sign}${plain}`;
}

function normalizeBarcode(raw) {
  const value = String(raw || "").trim();
  if (!value) {
    return "";
  }

  if (/^\d+$/.test(value)) {
    return value;
  }

  if (/[eE]/.test(value)) {
    const plain = scientificToPlain(value);
    return plain;
  }

  return value;
}

function parseVariantSpecs(raw) {
  const specs = {};
  for (const part of String(raw || "").split(";")) {
    const item = part.trim();
    if (!item) {
      continue;
    }
    if (item.includes(":")) {
      const [left, ...rest] = item.split(":");
      const key = left.trim();
      const val = rest.join(":").trim();
      if (key) {
        specs[key] = val;
      }
    } else {
      specs[item] = "";
    }
  }
  return specs;
}

function urlKey(url) {
  return String(url || "").trim().split("?", 1)[0].trim().toLowerCase();
}

function sanitizeMetafieldKey(raw) {
  const base = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return base || "value";
}

function buildHandle(title, familyId) {
  const base = String(title || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");

  const fam = String(familyId || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");

  return fam ? `${base}-${fam}` : base;
}

class ShopifyGraphQLClient {
  constructor(store, token, apiVersion = "2026-01", timeoutMs = 90000) {
    let normalizedStore = String(store || "").trim();
    normalizedStore = normalizedStore.replace(/^https?:\/\//, "").replace(/\/+$/, "");

    this.store = normalizedStore;
    this.token = String(token || "").trim();
    this.apiVersion = String(apiVersion || "").trim();
    this.timeoutMs = timeoutMs;
  }

  get url() {
    return `https://${this.store}/admin/api/${this.apiVersion}/graphql.json`;
  }

  async run(query, variables = {}, retries = 3) {
    const payload = JSON.stringify({ query, variables });

    for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const resp = await fetch(this.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Access-Token": this.token,
          },
          body: payload,
          signal: controller.signal,
        });

        const text = await resp.text();
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }

        if (!resp.ok) {
          if (resp.status === 429 && attempt <= retries) {
            await sleep(1000 * attempt);
            continue;
          }
          throw new Error(`HTTP ${resp.status}: ${text}`);
        }

        if (!parsed || typeof parsed !== "object") {
          throw new Error(`Invalid JSON response: ${text}`);
        }

        if (parsed.errors) {
          throw new Error(`GraphQL errors: ${JSON.stringify(parsed.errors)}`);
        }

        return parsed.data || {};
      } catch (err) {
        const isAbort = err && (err.name === "AbortError" || String(err.message || "").includes("aborted"));
        if ((isAbort || /network|fetch|timeout/i.test(String(err.message || ""))) && attempt <= retries) {
          await sleep(1000 * attempt);
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }

    throw new Error("GraphQL request failed after retries");
  }
}

function loadCsv(csvPath) {
  const raw = fs.readFileSync(csvPath, "utf8").replace(/^\uFEFF/, "");
  const rows = parse(raw, {
    skip_empty_lines: true,
    relax_column_count: true,
  });

  if (!rows.length) {
    throw new Error("CSV is empty");
  }

  const headers = rows[0].map((h) => String(h || ""));
  const normalizedHeaders = headers.map((h) => normalize(h));

  const required = {
    sku: "sku",
    family_identifier: "familyidentifier",
    title: "title",
    supplier: "supplier",
    alt_text: "alttext",
    product_type: "producttype",
    tag1: "tag1",
    tag2: "tag2",
    tag3: "tag3",
    tag4: "tag4",
    taxable: "taxable",
    barcode: "barcode",
    price: "price",
    body_html: "bodyhtml",
    variant_specs: "variantspecs",
    variant_titles: "varianttitles",
    weight: "weight",
    warranty: "warranty",
    country_of_origin: "countryoforigin",
    material: "material",
  };

  const indices = {};
  for (const [field, normalizedName] of Object.entries(required)) {
    const idx = normalizedHeaders.indexOf(normalizedName);
    if (idx < 0) {
      throw new Error(`Missing required column: ${field}`);
    }
    indices[field] = idx;
  }

  const imageIndices = [];
  headers.forEach((h, idx) => {
    if (String(h || "").trim().toLowerCase().includes("image")) {
      imageIndices.push(idx);
    }
  });

  if (!imageIndices.length) {
    throw new Error("No image columns found");
  }

  const parsedRows = [];
  for (let i = 1; i < rows.length; i += 1) {
    const rawRow = rows[i];
    if (!rawRow || !rawRow.some((c) => String(c || "").trim())) {
      continue;
    }

    const row = {};
    for (const [field, idx] of Object.entries(indices)) {
      row[field] = String(rawRow[idx] ?? "").trim();
    }

    const images = [];
    const seen = new Set();
    for (const idx of imageIndices) {
      const u = String(rawRow[idx] ?? "").trim();
      if (!u) {
        continue;
      }
      const k = urlKey(u);
      if (seen.has(k)) {
        continue;
      }
      seen.add(k);
      images.push(u);
    }

    row.image_urls = images;
    parsedRows.push(row);
  }

  return parsedRows;
}

function groupRows(rows) {
  const groups = new Map();

  rows.forEach((row, i) => {
    const family = row.family_identifier || `single-${row.sku || i + 1}`;
    if (!groups.has(family)) {
      groups.set(family, []);
    }
    groups.get(family).push(row);
  });

  return groups;
}

function variantOptionValues(row, index) {
  const value = row.variant_titles || row.sku || `Variant ${index + 1}`;
  return [{ optionName: "Title", name: value }];
}

function buildProductInputs(familyId, groupRowsList) {
  const first = groupRowsList[0];
  const tags = [first.tag1, first.tag2, first.tag3, first.tag4].map((t) => String(t || "").trim()).filter(Boolean);

  const allImages = [];
  const seenImages = new Set();
  const skuToImages = {};
  const variantMetafieldsBySku = {};

  const variants = [];

  groupRowsList.forEach((row, i) => {
    const sku = String(row.sku || "").trim();
    const rowImages = Array.isArray(row.image_urls) ? row.image_urls : [];
    skuToImages[sku] = rowImages;

    const alt = String(row.alt_text || "").trim();
    rowImages.forEach((u) => {
      const k = urlKey(u);
      if (seenImages.has(k)) {
        return;
      }
      seenImages.add(k);
      const image = { src: u };
      if (alt) {
        image.alt = alt;
      }
      allImages.push(image);
    });

    const variantMetafields = [];
    const vmf = (key, value, type) => {
      if (String(value || "").trim()) {
        variantMetafields.push({
          namespace: "custom",
          key: sanitizeMetafieldKey(key),
          value: String(value),
          type,
        });
      }
    };

    const warranty = String(row.warranty || "").trim();
    const supplierValue = String(row.supplier || "").trim();
    const material = String(row.material || "").trim();
    const country = String(row.country_of_origin || "").trim();
    const taxableValue = truthy(row.taxable);
    const taxableString = taxableValue ? "true" : "false";
    const weightLbs = parseWeightLbs(row.weight);

    const specsRaw = String(row.variant_specs || "").trim();
    const specsMap = parseVariantSpecs(specsRaw);
    const imageLinksJson = JSON.stringify(rowImages.map((src) => ({ src, alt: String(row.alt_text || "") })));

    vmf("warranty", warranty, "single_line_text_field");
    vmf("supplier", supplierValue, "multi_line_text_field");
    vmf("material", material, "multi_line_text_field");

    const specificationObj = {
      variant_specs: specsMap,
      variant_specs_raw: specsRaw,
      country_of_origin: country,
      taxable: taxableValue,
      variant_image_links: JSON.parse(imageLinksJson),
    };

    const specificationJson = JSON.stringify(specificationObj);
    vmf("specification", specificationJson, "json");
    vmf("specifications", specificationJson, "json");

    vmf("country_of_origin", country, "single_line_text_field");
    vmf("taxable", taxableString, "boolean");
    vmf("variant_image_links", imageLinksJson, "json");

    if (weightLbs !== null) {
      vmf("weight", JSON.stringify({ value: weightLbs, unit: "lb" }), "weight");
    }

    const variantInput = {
      optionValues: variantOptionValues(row, i),
      price: String(row.price || "").trim() || "0.00",
      taxable: taxableValue,
      inventoryItem: {
        tracked: false,
      },
    };

    if (sku) {
      variantInput.inventoryItem.sku = sku;
    }

    const barcode = normalizeBarcode(row.barcode);
    if (barcode) {
      variantInput.barcode = barcode;
    }

    if (country) {
      variantInput.inventoryItem.countryCodeOfOrigin = country;
    }

    if (weightLbs !== null) {
      variantInput.inventoryItem.measurement = {
        weight: { value: weightLbs, unit: "POUNDS" },
      };
    }

    variants.push(variantInput);
    if (sku) {
      variantMetafieldsBySku[sku] = variantMetafields;
    }
  });

  const productMetafields = [];
  if (String(first.supplier || "").trim()) {
    productMetafields.push({
      namespace: "custom",
      key: "supplier",
      value: String(first.supplier).trim(),
      type: "multi_line_text_field",
    });
  }

  return {
    title: String(first.title || ""),
    supplier: String(first.supplier || ""),
    product_type: String(first.product_type || ""),
    body_html: String(first.body_html || ""),
    tags,
    variants,
    images: allImages,
    sku_to_images: skuToImages,
    variant_metafields_by_sku: variantMetafieldsBySku,
    handle: buildHandle(first.title, familyId),
    product_metafields: productMetafields,
  };
}

async function getProductByHandle(client, handle) {
  const q = `
    query ProductByHandle($query: String!) {
      products(first: 1, query: $query) {
        nodes {
          id
          title
          handle
          variants(first: 250) {
            nodes {
              id
              sku
            }
          }
          media(first: 250) {
            nodes {
              id
            }
          }
        }
      }
    }
  `;

  const data = await client.run(q, { query: `handle:${handle}` });
  const nodes = data?.products?.nodes || [];
  return nodes[0] || null;
}

async function createProduct(client, productInput) {
  const m = `
    mutation ProductCreate($input: ProductInput!) {
      productCreate(input: $input) {
        product {
          id
          title
          handle
          variants(first: 250) {
            nodes {
              id
              sku
            }
          }
        }
        userErrors {
          field
          message
        }
      }
    }
  `;

  const data = await client.run(m, { input: productInput });
  const result = data.productCreate;
  if (result.userErrors && result.userErrors.length) {
    throw new Error(`productCreate userErrors: ${JSON.stringify(result.userErrors)}`);
  }
  return result.product;
}

async function bulkCreateVariants(client, productId, variants) {
  const m = `
    mutation ProductVariantsBulkCreate($productId: ID!, $variants: [ProductVariantsBulkInput!]!, $strategy: ProductVariantsBulkCreateStrategy) {
      productVariantsBulkCreate(productId: $productId, variants: $variants, strategy: $strategy) {
        productVariants {
          id
          sku
        }
        userErrors {
          field
          message
        }
      }
    }
  `;

  const data = await client.run(m, {
    productId,
    variants,
    strategy: "REMOVE_STANDALONE_VARIANT",
  });

  const result = data.productVariantsBulkCreate;
  if (result.userErrors && result.userErrors.length) {
    throw new Error(`productVariantsBulkCreate userErrors: ${JSON.stringify(result.userErrors)}`);
  }

  return result.productVariants || [];
}

async function bulkUpdateVariants(client, productId, variants) {
  const m = `
    mutation ProductVariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
      productVariantsBulkUpdate(productId: $productId, variants: $variants) {
        productVariants {
          id
          sku
        }
        userErrors {
          field
          message
        }
      }
    }
  `;

  const data = await client.run(m, { productId, variants });
  const result = data.productVariantsBulkUpdate;

  if (result.userErrors && result.userErrors.length) {
    throw new Error(`productVariantsBulkUpdate userErrors: ${JSON.stringify(result.userErrors)}`);
  }

  return result.productVariants || [];
}

async function createProductMedia(client, productId, images) {
  if (!images.length) {
    return [];
  }

  const media = images.map((img) => {
    const entry = {
      mediaContentType: "IMAGE",
      originalSource: img.src,
    };
    if (String(img.alt || "").trim()) {
      entry.alt = String(img.alt).trim();
    }
    return entry;
  });

  const m = `
    mutation ProductCreateMedia($productId: ID!, $media: [CreateMediaInput!]!) {
      productCreateMedia(productId: $productId, media: $media) {
        media {
          id
        }
        mediaUserErrors {
          field
          message
        }
      }
    }
  `;

  const data = await client.run(m, { productId, media });
  const result = data.productCreateMedia;

  if (result.mediaUserErrors && result.mediaUserErrors.length) {
    throw new Error(`productCreateMedia errors: ${JSON.stringify(result.mediaUserErrors)}`);
  }

  return (result.media || []).map((node) => node.id).filter(Boolean);
}

async function setMetafields(client, ownerId, metafields) {
  if (!metafields.length) {
    return 0;
  }

  const m = `
    mutation MetafieldsSet($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) {
        metafields {
          id
          key
          namespace
        }
        userErrors {
          field
          message
        }
      }
    }
  `;

  let applied = 0;
  const chunkSize = 25;

  for (let i = 0; i < metafields.length; i += chunkSize) {
    const chunk = metafields.slice(i, i + chunkSize).map((mf) => ({
      ownerId,
      namespace: mf.namespace,
      key: mf.key,
      type: mf.type,
      value: mf.value,
    }));

    const data = await client.run(m, { metafields: chunk });
    const result = data.metafieldsSet;

    if (result.userErrors && result.userErrors.length) {
      throw new Error(`metafieldsSet userErrors: ${JSON.stringify(result.userErrors)}`);
    }

    applied += (result.metafields || []).length;
  }

  return applied;
}

async function appendMediaToVariants(client, productId, createdVariants, mediaIdsByOrder, allImagesInOrder, skuToImages) {
  if (!mediaIdsByOrder.length || !createdVariants.length) {
    return 0;
  }

  const srcToMediaId = new Map();
  for (let i = 0; i < allImagesInOrder.length && i < mediaIdsByOrder.length; i += 1) {
    srcToMediaId.set(urlKey(allImagesInOrder[i].src), mediaIdsByOrder[i]);
  }

  const skuToVariantId = new Map();
  for (const v of createdVariants) {
    if (v && v.id) {
      skuToVariantId.set(String(v.sku || "").trim(), v.id);
    }
  }

  const variantMediaPairs = [];
  for (const [sku, urls] of Object.entries(skuToImages)) {
    const variantId = skuToVariantId.get(sku);
    if (!variantId) {
      continue;
    }

    const seen = new Set();
    const mediaIds = [];
    for (const u of urls || []) {
      const mediaId = srcToMediaId.get(urlKey(u));
      if (!mediaId || seen.has(mediaId)) {
        continue;
      }
      seen.add(mediaId);
      mediaIds.push(mediaId);
    }

    if (mediaIds.length) {
      variantMediaPairs.push([variantId, mediaIds[0]]);
    }
  }

  if (!variantMediaPairs.length) {
    return 0;
  }

  const m = `
    mutation ProductVariantAppendMedia($productId: ID!, $variantMedia: [ProductVariantAppendMediaInput!]!) {
      productVariantAppendMedia(productId: $productId, variantMedia: $variantMedia) {
        product {
          id
        }
        userErrors {
          field
          message
        }
      }
    }
  `;

  let attached = 0;

  for (const [variantId, mediaId] of variantMediaPairs) {
    const payload = {
      productId,
      variantMedia: [{ variantId, mediaIds: [mediaId] }],
    };

    const maxAttempts = 10;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const data = await client.run(m, payload);
      const result = data.productVariantAppendMedia;
      const errors = result.userErrors || [];

      if (!errors.length) {
        attached += 1;
        break;
      }

      if (errors.every((e) => String(e.message || "").includes("already has attached media"))) {
        attached += 1;
        break;
      }

      if (errors.every((e) => String(e.message || "").includes("Non-ready media")) && attempt < maxAttempts) {
        await sleep(3000);
        continue;
      }

      throw new Error(`productVariantAppendMedia userErrors: ${JSON.stringify(errors)}`);
    }
  }

  return attached;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseArgs(argv) {
  const args = {
    csv: process.env.CSV_PATH || "Stripped Rows.csv",
    apiVersion: process.env.SHOPIFY_API_VERSION || "2026-01",
    limit: Number(process.env.LIMIT || 0) || 0,
    families: process.env.FAMILIES || "",
    requestTimeout: Number(process.env.REQUEST_TIMEOUT_MS || 90000) || 90000,
    dryRun: false,
    store: process.env.SHOPIFY_STORE || "",
    token: process.env.SHOPIFY_ADMIN_TOKEN || "",
  };

  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    const next = argv[i + 1];

    if (a === "--csv" && next) {
      args.csv = next;
      i += 1;
    } else if (a === "--store" && next) {
      args.store = next;
      i += 1;
    } else if (a === "--token" && next) {
      args.token = next;
      i += 1;
    } else if (a === "--api-version" && next) {
      args.apiVersion = next;
      i += 1;
    } else if (a === "--limit" && next) {
      args.limit = Number(next) || 0;
      i += 1;
    } else if (a === "--families" && next) {
      args.families = next;
      i += 1;
    } else if (a === "--request-timeout" && next) {
      args.requestTimeout = Number(next) || 90000;
      i += 1;
    } else if (a === "--dry-run") {
      args.dryRun = true;
    } else if (a === "--help" || a === "-h") {
      args.help = true;
    }
  }

  return args;
}

function printHelp() {
  console.log("Usage:");
  console.log("  node upload_shopify_graphql.js --store <myshop.myshopify.com> --token <shpat_...> [options]");
  console.log("");
  console.log("Options:");
  console.log("  --csv <file>                CSV path (default: Stripped Rows.csv)");
  console.log("  --api-version <version>     Shopify API version (default: 2026-01)");
  console.log("  --limit <n>                 Process first n families only");
  console.log("  --families <a,b,c>          Only process these family identifiers");
  console.log("  --request-timeout <ms>      Request timeout in ms (default: 90000)");
  console.log("  --dry-run                   Print what would be uploaded");
  console.log("");
  console.log("Environment variable alternatives:");
  console.log("  SHOPIFY_STORE, SHOPIFY_ADMIN_TOKEN, SHOPIFY_API_VERSION, CSV_PATH, REQUEST_TIMEOUT_MS, LIMIT, FAMILIES");
}

async function main() {
  const args = parseArgs(process.argv);

  if (args.help) {
    printHelp();
    return 0;
  }

  if (!args.store || !args.token) {
    console.error("Missing required arguments: --store and --token");
    printHelp();
    return 1;
  }

  const csvPath = path.resolve(process.cwd(), args.csv);
  if (!fs.existsSync(csvPath)) {
    console.error(`CSV not found: ${csvPath}`);
    return 1;
  }

  const rows = loadCsv(csvPath);
  const groups = groupRows(rows);
  let familyIds = Array.from(groups.keys());

  if (args.families) {
    const selected = new Set(
      String(args.families)
        .split(",")
        .map((f) => f.trim())
        .filter(Boolean)
    );
    familyIds = familyIds.filter((id) => selected.has(id));
  }

  if (args.limit > 0) {
    familyIds = familyIds.slice(0, args.limit);
  }

  const client = new ShopifyGraphQLClient(args.store, args.token, args.apiVersion, args.requestTimeout);

  let created = 0;
  let skipped = 0;
  let failed = 0;
  let variantMediaLinked = 0;

  for (const familyId of familyIds) {
    try {
      const pack = buildProductInputs(familyId, groups.get(familyId));
      const handle = pack.handle;

      if (args.dryRun) {
        console.log(
          `[DRY RUN] Family=${familyId} Handle=${handle} Title=${JSON.stringify(pack.title)} Variants=${pack.variants.length} Images=${pack.images.length}`
        );
        continue;
      }

      const existing = await getProductByHandle(client, handle);
      if (existing) {
        skipped += 1;
        console.log(`[SKIP] Family=${familyId} Handle=${handle} already exists`);
        continue;
      }

      const productInput = {
        title: pack.title,
        descriptionHtml: pack.body_html,
        vendor: pack.supplier,
        productType: pack.product_type,
        tags: pack.tags,
        handle,
        status: "ACTIVE",
        metafields: pack.product_metafields,
      };

      const product = await createProduct(client, productInput);

      let variants;
      const isMultiVariantFamily = groups.get(familyId).length >= 2;
      if (isMultiVariantFamily) {
        variants = await bulkCreateVariants(client, product.id, pack.variants);
      } else {
        const defaultVariantNodes = (((product || {}).variants || {}).nodes || []);
        if (!defaultVariantNodes.length) {
          throw new Error("No default variant returned from productCreate for single-variant family");
        }

        const singleVariantInput = { ...pack.variants[0], id: defaultVariantNodes[0].id };
        delete singleVariantInput.optionValues;
        variants = await bulkUpdateVariants(client, product.id, [singleVariantInput]);
      }

      await setMetafields(client, product.id, pack.product_metafields);

      const skuToVariantId = {};
      for (const v of variants) {
        skuToVariantId[String(v.sku || "").trim()] = v.id;
      }

      for (const [sku, metafields] of Object.entries(pack.variant_metafields_by_sku)) {
        const variantId = skuToVariantId[sku];
        if (!variantId) {
          continue;
        }
        await setMetafields(client, variantId, metafields);
      }

      const mediaIds = await createProductMedia(client, product.id, pack.images);
      const linkedCount = await appendMediaToVariants(
        client,
        product.id,
        variants,
        mediaIds,
        pack.images,
        pack.sku_to_images
      );

      created += 1;
      variantMediaLinked += linkedCount;

      console.log(
        `[OK] Family=${familyId} ProductID=${product.id} Handle=${handle} Variants=${variants.length} Images=${mediaIds.length} VariantMediaLinked=${linkedCount}`
      );
    } catch (err) {
      failed += 1;
      console.error(`[ERROR] Family=${familyId}: ${err.message || String(err)}`);
    }
  }

  console.log(
    `Done. GroupsProcessed=${familyIds.length} Created=${created} Skipped=${skipped} Failed=${failed} VariantMediaLinked=${variantMediaLinked}`
  );

  return failed === 0 ? 0 : 2;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(err && err.stack ? err.stack : String(err));
    process.exitCode = 1;
  });
