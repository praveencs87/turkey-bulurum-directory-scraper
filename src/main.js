import { armKillSwitch, disarmKillSwitch } from './utils/timeoutManager.js';
import { Actor, log } from 'apify';
import { PlaywrightCrawler } from 'crawlee';

await Actor.init();

try {
    const input = await Actor.getInput();
    const { 
        keyword = 'care home', 
        location = 'London', 
        maxLeads = 100,
        proxyConfiguration 
    } = input || {};

    const proxyConfig = await Actor.createProxyConfiguration(proxyConfiguration || { 
        useApifyProxy: true,
        apifyProxyGroups: ['RESIDENTIAL'],
        apifyProxyCountry: 'GB'
    });

    log.info(`Searching Carehome.co.uk for "${keyword}" in "${location}"`);
    await Actor.charge({ eventName: 'apify-actor-start', count: 1 });

    let extractedCount = 0;

    const crawler = new PlaywrightCrawler({
        proxyConfiguration: proxyConfig,
        maxConcurrency: 2,
        navigationTimeoutSecs: 90,
        browserPoolOptions: {
            useFingerprints: true,
        },
        async requestHandler({ page, request, log, enqueueLinks }) {
            log.info(`Parsing directory page: ${request.url}`);
            
            await page.waitForSelector('.profile-card, .search-result, .list-card, .list-group-item', { timeout: 30000 }).catch(() => log.warning('Timeout waiting for DOM'));

            const title = await page.title();
            const body = await page.content();
            // Checking for Incapsula blocks
            if (title.includes('Attention Required') || body.includes('_Incapsula_Resource') || body.includes('Request unsuccessful')) {
                throw new Error('Blocked by Incapsula WAF. Retrying with residential proxy...');
            }

            const items = await page.$$('.profile-card, .search-result-item, .list-card, .list-group-item');
            
            for (const item of items) {
                if (extractedCount >= maxLeads) break;

                const nameElement = await item.$('h2, .profile-name, [itemprop="name"]');
                if (!nameElement) continue;
                const careHomeName = (await nameElement.innerText()).trim();

                const addressElement = await item.$('.address, [itemprop="address"]');
                const address = addressElement ? (await addressElement.innerText()).trim().replace(/\s+/g, ' ') : '';

                // Ratings (e.g. "9.8")
                const ratingElement = await item.$('.score, .rating, [itemprop="ratingValue"]');
                const rating = ratingElement ? (await ratingElement.innerText()).trim() : '';
                
                // Reviews count
                const reviewElement = await item.$('.reviews-count, [itemprop="reviewCount"]');
                const reviews = reviewElement ? (await reviewElement.innerText()).trim() : '';

                // Phones - often hidden behind a click or just displayed
                const phoneElement = await item.$('.tel, .phone, a[href^="tel:"]');
                let phone = phoneElement ? (await phoneElement.innerText()).trim() : '';
                if(phone.toLowerCase().includes('reveal') || phone.toLowerCase().includes('show')) {
                    try {
                        const phoneBtn = await item.$('button.tel-reveal, a.show-phone');
                        if (phoneBtn) {
                            await phoneBtn.click();
                            await page.waitForTimeout(500);
                            const updatedPhone = await item.$('a[href^="tel:"]');
                            phone = updatedPhone ? (await updatedPhone.getAttribute('href')).replace('tel:', '') : '';
                        }
                    } catch(e) {}
                }

                // Care Type (e.g., Nursing, Dementia)
                const typeElement = await item.$('.care-type, .tags');
                const careType = typeElement ? (await typeElement.innerText()).trim() : keyword;
                
                const urlElement = await item.$('h2 a, a.profile-link');
                const listingUrl = urlElement ? await urlElement.getAttribute('href') : '';
                const fullListingUrl = listingUrl && !listingUrl.startsWith('http') ? new URL(listingUrl, 'https://www.carehome.co.uk').toString() : listingUrl;

                if (careHomeName && careHomeName.length > 2) {
                    const record = {
                        careHomeName,
                        careType,
                        address,
                        phone,
                        rating: `${rating} ${reviews}`.trim(),
                        listingUrl: fullListingUrl,
                        scrapedAt: new Date().toISOString()
                    };

                    await Actor.pushData(record);
                    await Actor.charge({ eventName: 'lead-extracted', count: 1 });
                    extractedCount++;
                    log.info(`✅ Extracted: ${careHomeName} (${extractedCount}/${maxLeads})`);
                }
            }

            // Pagination
            if (extractedCount < maxLeads) {
                const hasNextPage = await page.$('a.next-page, a[rel="next"], li.next a');
                if (hasNextPage) {
                    const nextUrl = await hasNextPage.getAttribute('href');
                    if (nextUrl) {
                        const absoluteUrl = new URL(nextUrl, 'https://www.carehome.co.uk').toString();
                        log.info(`Enqueuing next page: ${absoluteUrl}`);
                        await enqueueLinks({
                            urls: [absoluteUrl],
                        });
                    }
                }
            }
        },
        async failedRequestHandler({ request, log }) {
            log.error(`Failed request: ${request.url}`);
        }
    });

    const startUrl = `https://www.bulurum.com/care_search_results.cfm/searchcounty/${encodeURIComponent(location.toLowerCase())}`;
    
    await crawler.addRequests([{
        url: startUrl
    }]);

    armKillSwitch(crawler);
    await crawler.run();
    disarmKillSwitch();

    log.info(`🎉 Done! Extracted ${extractedCount} UK care home leads.`);

} catch (error) {
    console.error('CRASH:', error);
    throw error;
} finally {
    await Actor.exit();
}
