# Apply a default RxNorm product with Tab

In a trusted VS Code workspace, type `Medication Dimineata: tyle` and press **Tab** immediately after `tyle`. The extension applies the configured Tylenol presentation directly. There is no product or DIN picker. On its own line, `tyle` followed by Tab creates a declaration with the first available local alias, such as `Med1` or `Med2`. Typing the prefix after `Medication Dimineata:` keeps `Dimineata` as the alias used in the Plan. Prefixes are case-insensitive and need no quotes.

For example, with the bundled Tylenol mapping and the July 3, 2024 Canadian monograph, the resulting medication line is:

```text
Medication Dimineata: dose 500 mg route PO frequency 4-6H PRN strength 500 mg
```

Each field is ordinary editable DSL text. The dose and interval in this example represent one passage for the specified presentation and population. The source passage also sets single-dose and daily limits. [Tylenol monograph, page 14](https://pdf.hres.ca/dpd_pm/00076531.PDF#page=14).

Hover over **Product Details** below the medication to see the full RxNorm product name, RxCUI, DIN, release, current order fields and, once the PDF is recorded, its checksum. Click the control to keep those details open. Enable VS Code's `editor.codeLens` setting if the control is hidden. To open the PDF, place the cursor in the medication and run **Clinical DSL: Open Health Canada Product Monograph**.

## Set up the default

Use the matching `scala-testing-lab` checkout with the RxNorm release, Canadian Drug Product Database (DPD) and monographs installed by bootstrap. Start the local terminology service in the Scala checkout:

```sh
sbt "run serve-products 8765"
```

If sbt is installed via the project launcher, use:

```sh
java -Dsbt.supershell=false -Dsbt.log.noformat=true -jar /path/to/sbt-launch.jar "run serve-products 8765"
```

Keep the service running. It connects to local PostgreSQL using the Scala process environment. Configure the Scala project path, tools, database and password in the extension for final resolution. From `clinical-dsl-demo`, run `npm ci`, `npm run langium:generate` and `npm run build` after updating the checkout, then reload the extension development host.

The extension ships with this configuration. Set the release to the one imported locally:

```json
{
  "clinicalDsl.rxnorm.searchEnabled": true,
  "clinicalDsl.rxnorm.searchUrl": "http://127.0.0.1:8765",
  "clinicalDsl.rxnorm.release": "2026-10-05",
  "clinicalDsl.rxnorm.defaultProducts": {
    "Tylenol": { "rxcui": "209459", "din": "00559407" }
  }
}
```

Each setting entry maps a shortcut to one exact RxNorm product and one eight-digit Canadian DIN. Keep both IDs as strings to preserve leading zeroes. The shipped entry is the **500 mg** Tylenol Extra Strength oral tablet. A project chooses its preferred presentation explicitly. The extension collects no usage statistics to rank products.

Two or more typed characters can match a configured shortcut. Type more characters when several names share the prefix. An exact shortcut takes precedence. With one configured default, Tab immediately after `Medication Dimineata:` also applies it. Outside an eligible product position, Tab keeps its usual editor behavior. The local service verifies the RxCUI and DIN together for the configured release. If it cannot verify them, the extension leaves the text in place.

## Where the inline values come from

| Field | Source |
| --- | --- |
| `strength` | An unambiguous supported strength for the exact Canadian presentation. |
| `route` | A single Canadian catalog route the DSL can represent, such as oral → `PO`. |
| `dose` and `frequency` | One supported regimen extracted from the verified English product monograph for that presentation. |

The editor fills missing fields and preserves values already entered. When only dose or frequency is present, a draft must agree with that value to fill its counterpart. If the PDF or an applicable regimen is unavailable, supported catalog values can still appear. Unsupported or ambiguous values remain for the clinician to enter. The clinician can review and edit all four fields before final resolution.

## Saving, copying and validating

The medication alias remains the name used by `Plan`. The document stores a generated `// @rxnorm` comment above the declaration containing its alias, RxCUI, release, DIN and exact display name. A separate `// @monograph` comment records the matching PDF checksum. Keep both with the declaration when copying it. If you rename an alias, keep it consistent in its markers and Plan references. Reopening the file restores the same presentation even if the workspace default later changes.

Langium checks edits to dose and frequency against the pinned source and marks the affected field. A missing, superseded or unsupported source is reported. Use **Clinical DSL: Open Health Canada Product Monograph** to review the source or a revised PDF for the saved DIN. Changing the RxNorm release requires reapplying and verifying the product against the intended release. Final resolution verifies the exact binding, any supplied product qualifiers and the dose and frequency against the pinned monograph.

The companion bridge exports `productBinding` with `rxcui`, `display` and `release`. A pinned monograph adds `monographSource` with `din` and `sha256` to the mention and uses request schema `3` (`explicit-monograph-v1`). A product-only binding uses schema `2` (`explicit-product-v1`). Unbound documents keep schema `1` (`exact-v1`). Older declarations with inline `product` and `rxcui` remain readable.
