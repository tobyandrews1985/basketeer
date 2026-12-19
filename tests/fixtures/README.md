# Dated public catalogue fixtures

`tesco-dietary-2026-12-18.json` contains minimal public product fields captured
from anonymous UK Tesco product lookups on 18 December 2026. Each entry links
to its source product page. Prices, availability, account data and credentials
are intentionally excluded. No online fetch is needed to run the tests.

Cases:

- 321826765: Tesco Free From Shortbread Biscuits. The product page explicitly
  labels gluten-free, milk-free and vegan. The API's allergy text instead carries
  a soya precaution. Do not manufacture structured Free From groups from page labels.
- 307144095: NOMO Caramel Bar. The product page explicitly describes dairy- and
  gluten-free suitability; the API includes an allergy-suitability statement.
- 309177185: Galaxy Vegan Instant Hot Chocolate. Milk cross-contact warning
  spans two strings, with HTML emphasis opening in one and closing in the other.
- 313523749: Lindt Classic Vegan Caramel Sea Salt. Vegan-labelled, but the API
  preserves a nuts-and-milk-traces precaution with uppercase allergen names.
- 264375347: Oreo Vanilla Cookies. Uppercase HTML-bearing milk precaution.
  This fixture is not evidence of vegan status; the checked page says vegetarian.

Page dietary labels are provenance, not fields returned by this SDK. The tests
verify faithful data transport, not dietary classification or certification.
Vegan must not be equated with milk-free; an absent declaration is unknown.

These are historical regression snapshots, not current food-safety guidance.
Recipes, labels and SKU availability can change. Check current package labels
before consumption. If refreshing a fixture, deliberately review and record the
new capture date and source evidence; never silently refresh snapshots during CI.
