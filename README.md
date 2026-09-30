## What does YallaMotor Used Cars Scraper do?

YallaMotor Used Cars Scraper collects used car listings from YallaMotor, the leading vehicle marketplace in the UAE and Egypt. Provide the default used cars page or a filtered listing URL, choose how many listings you need, and receive structured records with price, mileage, specs, seller details, vehicle images, and the direct listing URL. It is built for price monitoring, inventory analysis, market research, lead generation, and automotive reporting workflows.

The Actor works with both `uae.yallamotor.com` and `egypt.yallamotor.com`. Each dataset item is cleaned before saving: empty fields are removed and duplicate listings are dropped, so the output is ready for spreadsheets, dashboards, and downstream applications without extra cleanup.

## Why use YallaMotor Used Cars Scraper?

- **Structured vehicle datasets** - Replace manual copy-paste with consistent listing records that can be searched, compared, and exported.
- **Price and market monitoring** - Run the same search again to compare asking prices, mileage, cities, and inventory over time.
- **Rich listing fields** - Every record includes regional specs, drive type, color, doors, seller type, and other details published on the listing page.
- **Fast extraction** - Listings are read directly from the search results pages, so runs finish quickly even at large result counts.
- **Residential proxy by default** - Runs use Apify residential proxy out of the box for stable access, with no setup required.
- **Clean output** - Empty and duplicate values are removed automatically, so the dataset stays production-ready.
- **Automation-ready** - Schedule recurring runs, connect webhooks, or retrieve results through the Apify API.
- **Easy to run** - The Actor runs from Apify Console with form-based inputs and needs no coding.

## What data can you extract from YallaMotor?

Each listing can include the following fields when YallaMotor publishes that information:

| Field | Description |
|-------|-------------|
| `title` | Listing title, such as year, make, and model |
| `price_aed` | Numeric price in AED |
| `year` | Model year |
| `mileage_km` | Odometer reading in kilometers |
| `city` | Listing city |
| `fuel_type` | Fuel type such as Petrol, Diesel, or Hybrid |
| `transmission` | Transmission type such as Automatic or Manual |
| `body_style` | Body style such as Sedan, SUV, or Coupe |
| `drive_type` | Drive configuration such as Front, Rear, or All wheel drive |
| `make` and `model` | Vehicle manufacturer and model name |
| `regional_specs` | Regional specification label when available |
| `price_rating` | Deal rating label such as Fair Deal or Good Deal when shown |
| `photos_count` | Number of photos published for the listing |
| `featured` and `certified` | Listing badges when present |
| `image_url` | Primary vehicle image URL |
| `images` | Vehicle image URLs collected from the listing page |
| `url` | Direct YallaMotor listing URL |
| `scraped_at` | ISO timestamp showing when the record was collected |

## How to use YallaMotor Used Cars Scraper

1. Open YallaMotor Used Cars Scraper in Apify Console.
2. Use the default used cars page, or open YallaMotor, apply filters (city, make, model, price, year), and copy the resulting public URL into `startUrl`.
3. Set `results_wanted` for the number of listings you want and `max_pages` as a safety cap.
4. Run the Actor and review the dataset preview.
5. Download the results as JSON, CSV, Excel, or XML, or connect the dataset to your workflow.

For a quick test, use a limit of 20 listings. Once the dataset has the vehicles and fields you expect, increase the limit or schedule a repeat run for monitoring.

## Input Parameters

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `startUrl` | String | No | `https://uae.yallamotor.com/used-cars` | Starting listing page URL. Use the default used cars page or any filtered used-cars URL. |
| `results_wanted` | Integer | No | `20` | Maximum number of listings to save. Minimum value is `1`. |
| `max_pages` | Integer | No | `10` | Safety cap for how many listing pages to scan. Minimum value is `1`. |
| `proxyConfiguration` | Object | No | `{"useApifyProxy": true, "apifyProxyGroups": ["RESIDENTIAL"]}` | Proxy settings. Apify residential proxy is used by default for stable access. |

## Output Data

| Field | Type | Description |
|-------|------|-------------|
| `listing_id` | Number | Unique listing ID parsed from the listing URL |
| `title` | String | Listing title |
| `url` | String | Direct listing URL |
| `price_aed` | Number | Numeric price in AED |
| `price_text` | String | Human-readable price text |
| `currency` | String | Price currency code such as AED |
| `price_rating` | String | Deal rating label when shown |
| `price_valid_until` | String | Price validity date when published |
| `availability` | String | Availability status such as InStock |
| `year` | Number | Model year |
| `mileage_km` | Number | Mileage in kilometers |
| `city` | String | Listing city |
| `fuel_type` | String | Fuel type |
| `transmission` | String | Transmission type |
| `regional_specs` | String | Regional specs label |
| `body_style` | String | Vehicle body style |
| `drive_type` | String | Drive wheel configuration |
| `color` | String | Exterior color |
| `number_of_doors` | Number | Number of doors |
| `number_of_cylinders` | Number | Engine cylinder count |
| `condition` | String | Listing condition text |
| `seller_type` | String | Seller type when available |
| `certified` | String | Certification flag when available |
| `featured` | Boolean | Whether the listing is featured |
| `photos_count` | Number | Number of photos published for the listing |
| `make` | String | Vehicle make |
| `model` | String | Vehicle model |
| `description` | String | Vehicle description |
| `seller_description` | String | Seller description snippet from the listing card |
| `image_url` | String | Primary vehicle image URL |
| `images` | Array | Vehicle image URLs collected from the listing page |
| `source` | String | Source domain such as `uae.yallamotor.com` |
| `source_page` | String | Listing page used for extraction |
| `scraped_at` | String | ISO timestamp of extraction |

## Usage Examples

### Basic run

Collect the first 20 listings from the default YallaMotor UAE used cars page:

```json
{
  "startUrl": "https://uae.yallamotor.com/used-cars",
  "results_wanted": 20,
  "max_pages": 3
}
```

### City-filtered listing URL

Collect a larger snapshot from a city or filter page by copying the public URL after applying filters on YallaMotor:

```json
{
  "startUrl": "https://uae.yallamotor.com/used-cars/ct_dubai",
  "results_wanted": 50,
  "max_pages": 8
}
```

### Larger run

Collect a larger volume. Apify residential proxy is used by default for stable access:

```json
{
  "startUrl": "https://uae.yallamotor.com/used-cars",
  "results_wanted": 500,
  "max_pages": 25
}
```

## Sample Output

```json
{
  "listing_id": 2097481,
  "title": "Used Nissan Sentra 1.6L SV 2014",
  "url": "https://uae.yallamotor.com/used-cars/nissan/sentra/2014/used-nissan-sentra-1-6l-sv-2014-2097481",
  "price_aed": 12000,
  "price_text": "AED 12000",
  "year": 2014,
  "mileage_km": 333000,
  "city": "sharjah",
  "fuel_type": "Petrol",
  "transmission": "Automatic",
  "body_style": "Sedan",
  "drive_type": "Front-wheel drive",
  "color": "Silver",
  "make": "nissan",
  "model": "sentra",
  "condition": "https://schema.org/UsedCondition",
  "image_url": "https://ymimg1.b8cdn.com/resized/used_car/2026/3/14/2097481/pictures/16369478/webp_listing_main_IMG_20260304_115237.jpg_std.webp",
  "images": [
    "https://ymimg1.b8cdn.com/resized/used_car/2026/3/14/2097481/pictures/16369478/webp_listing_main_IMG_20260304_115237.jpg_std.webp"
  ],
  "source": "uae.yallamotor.com",
  "source_page": "https://uae.yallamotor.com/used-cars?page=1",
  "scraped_at": "2026-08-03T10:30:00.000Z"
}
```

## Tips for Best Results

- **Start with small runs** - Test with `results_wanted: 20` and `max_pages: 2-3` first, then increase the limits after checking the output shape.
- **Use filtered URLs** - For focused collections, apply filters on YallaMotor first, then copy the full public used-cars URL into `startUrl`.
- **Keep runs efficient** - Listings are read straight from search result pages, so you can raise `results_wanted` and `max_pages` without a large slowdown.
- **About vehicle images** - Each record includes the image URLs published on the listing page (a primary image per listing). Multi-photo galleries that appear only on individual listing pages are not collected, which keeps runs fast.
- **Expect optional fields** - YallaMotor listings do not all publish the same details. A missing field means the source listing did not provide that value.
- **Schedule recurring runs** - Save a stable URL and schedule the Actor to create regular inventory and price snapshots.
- **Report source changes** - Public listing pages can change. If a saved run stops returning expected fields, report the issue through the Actor's Issues tab with the affected public URL.

## Integrations

- **Google Sheets** - Export vehicle listings for price comparisons, market summaries, and team review.
- **Airtable** - Build searchable used-car inventory databases.
- **Webhooks** - Send completed run data to a downstream application or alerting workflow.
- **Make or Zapier** - Add new listing records to no-code automations.
- **Apify API** - Retrieve datasets programmatically for dashboards, databases, and AI agents.
- **CSV, Excel, JSON, and XML** - Download the dataset in a format suitable for analysis, reporting, or data exchange.

## Frequently Asked Questions

### What happens if YallaMotor blocks a run?

The Actor automatically recovers from temporary blocks and rotates its request identity. Apify residential proxy is enabled by default for stable access. If a listing page remains inaccessible, the run fails with an explanatory log instead of reporting a successful empty dataset, and listings saved before the failure remain in the dataset. Residential proxy traffic may incur additional charges.

### Can I export YallaMotor data to CSV or Excel?

Yes. Apify datasets can be downloaded in CSV, Excel, JSON, XML, and other supported formats after the run completes.

### How many listings can I collect?

You can collect as many as are available through pagination. Use `results_wanted` to set the collection target and `max_pages` as a safety cap on the number of listing pages scanned.

### Can I scrape filtered listing pages?

Yes. Set `startUrl` to any YallaMotor used-cars listing URL, including city, make, model, price, and year filter pages.

### Does the Actor support both UAE and Egypt?

Yes. The Actor works with `uae.yallamotor.com` and `egypt.yallamotor.com`. Use the matching used-cars URL as `startUrl`.

### Why are some fields missing from some records?

YallaMotor listings do not all publish the same details. Empty and placeholder values are removed from output, so a missing field usually means the source listing did not provide that value.

### Can I run YallaMotor Used Cars Scraper on a schedule?

Yes. Create an Apify schedule for the Actor to refresh your vehicle dataset hourly, daily, weekly, or at another interval.

### Is this Actor suitable for non-technical users?

Yes. Paste a used-cars URL into the input form, choose a listing limit, run the Actor, and download the completed dataset without writing code.

### Is it legal to scrape YallaMotor?

Collecting public web data can be lawful, but you are responsible for complying with applicable laws, YallaMotor terms, privacy obligations, and any restrictions that apply to your use of the data.

## Related Actors

- [Cars.com Scraper](https://apify.com/shahidirfan/cars-com-scraper) - Collect vehicle listings, prices, mileage, VINs, dealer details, and images from Cars.com.
- [Bid.cars Scraper](https://apify.com/shahidirfan/bid-cars-scraper) - Collect auction vehicle listings, lot details, damage information, bids, and images from Bid.cars.
- [Cinch.co.uk Vehicle Scraper](https://apify.com/shahidirfan/cinch-co-uk-vehicle-scraper) - Extract UK used car listings with prices, mileage, specifications, and finance data from Cinch.co.uk.
- [Copart Vehicle Auction Scraper](https://apify.com/shahidirfan/copart-vehicle-auction-scraper) - Collect Copart vehicle auction listings with VINs, bids, lot details, damage, locations, and images.

## Support

For issues, feature requests, or custom Actor work, use the Issues tab on the Actor page or contact the developer through Apify.

## Legal Notice

YallaMotor Used Cars Scraper is intended for legitimate collection of publicly available vehicle-listing data. Users are responsible for complying with applicable laws, YallaMotor terms, and privacy requirements when collecting, storing, sharing, or using data.