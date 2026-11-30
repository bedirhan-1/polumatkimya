/**
 * Takes a product off the site without deleting it.
 *
 * - Sets `status` to "archived" on the published document and on its draft (if any).
 *   The site only lists / renders products whose status is "published".
 * - Removes every reference to the product from other documents (related products,
 *   home page product section, product showcase blocks, application areas, posts,
 *   the `productOrder` list ...), because those lists do not check the status and
 *   would otherwise still show a card that links to a 404.
 * - Nothing is deleted, so the product can be restored by setting its status back
 *   to "published" in Studio (the removed references have to be added again by hand).
 *
 * Defaults to dry-run. Never writes unless --write is passed.
 *
 * Usage:
 *   bun run archive:product -- --slug=contact-cleaner-spray
 *   bun run archive:product -- --slug=contact-cleaner-spray --write
 *   bun run archive:product -- --slug=contact-cleaner-spray --write --dataset=development
 */
import {createClient} from '@sanity/client'
import {existsSync, readFileSync} from 'node:fs'
import path from 'node:path'

type Json = unknown

/**
 * Returns the Sanity `unset` paths that remove every reference to `targetId` from `doc`.
 * - A reference inside an array is removed with `array[_ref=="id"]`.
 * - A single reference field is removed with the field path.
 * Array items that have a `_key` are addressed by key, so paths stay stable.
 */
export function collectReferencePaths(doc: Json, targetId: string): string[] {
  const paths = new Set<string>()

  const isTargetRef = (value: Json): boolean =>
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as {_ref?: unknown})._ref === targetId

  const walk = (value: Json, currentPath: string) => {
    if (Array.isArray(value)) {
      if (value.some(isTargetRef)) paths.add(`${currentPath}[_ref=="${targetId}"]`)
      value.forEach((item, index) => {
        if (isTargetRef(item)) return
        const key =
          typeof item === 'object' && item !== null ? (item as {_key?: unknown})._key : undefined
        const childPath =
          typeof key === 'string' ? `${currentPath}[_key=="${key}"]` : `${currentPath}[${index}]`
        walk(item, childPath)
      })
      return
    }
    if (typeof value === 'object' && value !== null) {
      for (const [name, child] of Object.entries(value as Record<string, Json>)) {
        if (name === '_id' || name === '_type' || name === '_rev') continue
        const childPath = currentPath ? `${currentPath}.${name}` : name
        if (isTargetRef(child)) paths.add(childPath)
        else walk(child, childPath)
      }
    }
  }

  walk(doc, '')
  return [...paths]
}

function loadEnvFile(filePath: string) {
  if (!existsSync(filePath)) return
  for (const rawLine of readFileSync(filePath, 'utf8').split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const separator = line.indexOf('=')
    if (separator <= 0) continue
    const keyName = line.slice(0, separator).trim()
    let value = line.slice(separator + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (!(keyName in process.env)) process.env[keyName] = value
  }
}

function getFlagValue(name: string) {
  const prefix = `--${name}=`
  return process.argv.find((argument) => argument.startsWith(prefix))?.slice(prefix.length)
}

async function main() {
  loadEnvFile(path.resolve(process.cwd(), '.env.local'))
  loadEnvFile(path.resolve(process.cwd(), '.env'))

  const write = process.argv.includes('--write')
  const slug = getFlagValue('slug')
  if (!slug) throw new Error('Pass the product slug, e.g. --slug=contact-cleaner-spray')

  const projectId = process.env.NEXT_PUBLIC_SANITY_PROJECT_ID
  const token = process.env.SANITY_API_WRITE_TOKEN
  const dataset = getFlagValue('dataset') || process.env.NEXT_PUBLIC_SANITY_DATASET || 'production'
  const apiVersion = process.env.NEXT_PUBLIC_SANITY_API_VERSION || '2026-08-02'
  if (!projectId) throw new Error('Missing NEXT_PUBLIC_SANITY_PROJECT_ID')
  if (!token) throw new Error('Missing SANITY_API_WRITE_TOKEN')
  const client = createClient({projectId, dataset, apiVersion, token, useCdn: false})

  const products = await client.fetch<Array<{_id: string; status?: string}>>(
    `*[_type == "product" && slug.current == $slug]{_id, status}`,
    {slug},
    {perspective: 'raw'},
  )
  if (products.length === 0) throw new Error(`No product with slug "${slug}"`)
  const productIds = products.map((product) => product._id)

  console.log(`Dataset: ${dataset}`)
  console.log(write ? 'Mode: WRITE' : 'Mode: dry-run (pass --write to apply)')
  console.log(`\nProduct "${slug}":`)
  for (const product of products) console.log(`  ${product._id}  status=${product.status ?? '—'}`)

  const referencing = await client.fetch<Array<Record<string, Json> & {_id: string; _type: string}>>(
    `*[references($ids) && !(_id in $ids)]`,
    {ids: productIds},
    {perspective: 'raw'},
  )

  const plans = referencing
    .map((doc) => ({
      doc,
      paths: productIds.flatMap((id) => collectReferencePaths(doc, id)),
    }))
    .filter((plan) => plan.paths.length > 0)

  console.log(`\nReferences to remove (${plans.length} document(s)):`)
  for (const {doc, paths} of plans) {
    console.log(`  ${doc._id} [${doc._type}]`)
    for (const refPath of paths) console.log(`      - ${refPath}`)
  }
  const unresolved = referencing.filter((doc) => !plans.some((plan) => plan.doc._id === doc._id))
  if (unresolved.length > 0) {
    console.log(`\nReferencing documents with no removable path (check in Studio):`)
    for (const doc of unresolved) console.log(`  ${doc._id} [${doc._type}]`)
  }

  if (!write) {
    console.log('\nDry run only. Nothing was changed.')
    return
  }

  const transaction = client.transaction()
  for (const {doc, paths} of plans) transaction.patch(doc._id, (patch) => patch.unset(paths))
  for (const product of products) transaction.patch(product._id, (patch) => patch.set({status: 'archived'}))
  await transaction.commit({autoGenerateArrayKeys: false})

  console.log(
    `\nArchived ${products.length} product document(s) and cleaned ${plans.length} referencing document(s).`,
  )
}

if (process.argv[1]?.includes('archive-product')) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
