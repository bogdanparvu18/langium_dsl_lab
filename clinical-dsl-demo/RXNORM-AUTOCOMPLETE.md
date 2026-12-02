# Apply a default RxNorm product with Tab

In a trusted VS Code workspace type `ac` or `ace` on a new line and press **Tab**. The editor applies the configured Tylenol Extra Strength presentation and names the declaration `acetaminophen`, its verified RxNorm ingredient. The brand shorthand `tyle` selects the same product. Alternatively, `as` or `asp` selects the configured aspirin presentation. These prefixes are case-insensitive and need no quotes.

With the bundled Tylenol mapping and the July 3, 2024 Canadian monograph, the generated declaration is

```text
Medication acetaminophen: dose 500 mg route PO frequency 4-6H PRN strength 500 mg
```

Each field is ordinary editable DSL text. The dose and interval in this example represent one passage for the specified presentation and population. The source passage also sets single-dose and daily limits. [Tylenol monograph, page 14](https://pdf.hres.ca/dpd_pm/00076531.PDF#page=14).

For the aspirin 500 mg oral tablet (RxCUI `198471`, DIN `02150336`), the November 18, 2026 monograph gives a distinct instruction for pain and fever in adults aged 18 and over. Page 57 of the Aspirin Extra Strength patient leaflet gives one or two tablets per dose, with a maximum of eight tablets daily. The draft uses the lower stated dose. The adjacent migraine instructions have a different initial dose. [Aspirin monograph, page 57](https://pdf.hres.ca/dpd_pm/00086743.PDF#page=57).

```text
Medication aspirin: dose 500 mg route PO frequency 4-6H PRN strength 500 mg
```

As you type the first two or three letters, a read-only inline preview shows the proposed declaration. The product catalog supplies the route and strength. Dose and frequency appear when the matching verified PDF is already cached and contains a supported instruction. Press Tab to write the editable declaration. Typing alone never downloads a PDF. If the preview is hidden, enable `editor.inlineSuggest.enabled`.

Hover over **Product Details** below the medication to see the full RxNorm product name, RxCUI, DIN, release, current order fields and, once the PDF is recorded, its checksum. Click the control to keep those details open. Enable VS Code's `editor.codeLens` setting if the control is hidden. A verified regimen also shows its population, indication when stated, and PDF page in the same workspace. To open the PDF, place the cursor in the medication and run **Clinical DSL: Open Health Canada Product Monograph**.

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
    "Tylenol": { "rxcui": "209459", "din": "00559407", "substances": ["acetaminophen"], "default": true },
    "aspirin": { "rxcui": "198471", "din": "02150336" }
  }
}
```

Each entry maps a product shortcut and optional `substances` search terms to one exact RxNorm product and Canadian DIN. Keep both identifiers as strings to preserve leading zeroes. The project defines the preferred presentation. The service returns the ingredients from RxNorm, and these determine the medication name written in the document.

Two or more typed characters can match a shortcut or substance. The shipped Tylenol entry has `default: true`, so Tab immediately after a declaration’s colon applies Tylenol. An ambiguous prefix leaves the draft in place until you type enough characters to identify a single product. The local service verifies the RxCUI and DIN together for the configured release.

## Where the inline values come from

| Field | Source |
| --- | --- |
| `strength` | An unambiguous supported strength for the exact Canadian presentation. |
| `route` | A single Canadian catalog route the DSL can represent, such as oral → `PO`. |
| `dose` and `frequency` | One supported regimen extracted from the verified English product monograph for that presentation. |

The editor fills missing fields and preserves values already entered. When only dose or frequency is present, a draft must agree with that value to fill its counterpart. If the PDF or an applicable regimen is unavailable, supported catalog values can still appear. Unsupported or ambiguous values remain for the clinician to enter. The clinician can review and edit all four fields before final resolution.

## Saving, copying and validating

An existing declaration such as `Medication Dimineata: ace` becomes `Medication acetaminophen:`. The editor updates linked Plan references in the same file. It declines a rename that would break a reference in another file. If `acetaminophen` is already in use, the new order uses an available name such as `acetaminophen_2`. The generated `// @rxnorm` comment stores the declaration name, RxCUI, release, DIN and exact product display. A separate `// @monograph` comment records the matching PDF checksum. Keep both when copying the declaration to preserve its identity across workspaces and preference changes.

Langium checks edits to dose and frequency against the pinned source and marks the affected field. A missing, superseded or unsupported source is reported. Use **Clinical DSL: Open Health Canada Product Monograph** to review the source or a revised PDF for the saved DIN. Changing the RxNorm release requires reapplying and verifying the product against the intended release. Final resolution verifies the exact binding, any supplied product qualifiers and the dose and frequency against the pinned monograph.

The companion bridge exports `productBinding` with `rxcui`, `display` and `release`. A pinned monograph adds `monographSource` with `din` and `sha256` to the mention and uses request schema `3` (`explicit-monograph-v1`). A product-only binding uses schema `2` (`explicit-product-v1`). Unbound documents keep schema `1` (`exact-v1`). Older declarations with inline `product` and `rxcui` remain readable.
