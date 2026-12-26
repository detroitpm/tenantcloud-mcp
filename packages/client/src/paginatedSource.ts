import type {
  TcContact,
  TcLease,
  TcProperty,
  TcTransaction,
  TcUnit,
} from "./models.js";
import type { TcTransactionCategory, TcTransactionStatus } from "./json.js";

export interface Page<T> {
  entries: T[];
  pageNo: number;
  totalEntries: number;
}

export type PageGetter<T> = (
  pageNo: number,
  extraUrl: string,
  signal?: AbortSignal,
  take?: number,
) => Promise<Page<T>>;

/**
 * Page size asked for with `take`. Without it TenantCloud sends 12 rows a page,
 * which turns one list into dozens of requests. The server may cap it lower
 * (leases stop at 50), so paging still follows the reported total.
 */
export const MAX_PAGE_SIZE = 200;

export class PaginatedSource<T> {
  constructor(
    protected readonly pageGetter: PageGetter<T>,
    protected readonly extraUrl: string = "",
  ) {}

  getPage(pageNo = 1, signal?: AbortSignal, take?: number): Promise<Page<T>> {
    return this.pageGetter(pageNo, this.extraUrl, signal, take);
  }

  /**
   * Fetches pages until the server-reported total is reached or the number of
   * collected entries reaches maxResults. Never returns more than maxResults.
   */
  async getAll(maxResults = 300, signal?: AbortSignal): Promise<T[]> {
    const result: T[] = [];
    const take = Math.min(Math.max(maxResults, 1), MAX_PAGE_SIZE);
    let pageNo = 1;

    while (result.length < maxResults) {
      signal?.throwIfAborted();
      const { entries, totalEntries } = await this.getPage(pageNo++, signal, take);
      result.push(...entries);

      if (result.length >= totalEntries || entries.length === 0) {
        break;
      }
    }

    return result.slice(0, maxResults);
  }

  protected withExtra(extra: string): this {
    const ctor = this.constructor as new (pageGetter: PageGetter<T>, extraUrl: string) => this;
    return new ctor(this.pageGetter, this.extraUrl + extra);
  }
}

export class ContactsSource extends PaginatedSource<TcContact> {
  onlyTenants(): this {
    return this.withExtra("&filter[roles][]=tenant");
  }

  onlyMovedIn(): this {
    return this.withExtra("&filter[tenant_contact_type]=moved_in");
  }

  onlyProfessionals(): this {
    return this.withExtra("&filter[roles][]=professional");
  }

  onlyArchived(): this {
    return this.withExtra("&filter[status]=archived");
  }
}

export class PropertiesSource extends PaginatedSource<TcProperty> {}

export class UnitsSource extends PaginatedSource<TcUnit> {
  onlyOccupied(): this {
    return this.withExtra("&filter[is_rented]=true");
  }

  onlyVacant(): this {
    return this.withExtra("&filter[is_rented]=false");
  }

  forProperty(propertyId: number): this {
    return this.withExtra(`&filter[property_id][]=${propertyId}`);
  }
}

export class TransactionsSource extends PaginatedSource<TcTransaction> {
  forTenant(tenantId: number): this {
    return this.withExtra(`&filter[client_id]=${tenantId}`);
  }

  forProperty(propertyId: number): this {
    return this.withExtra(`&filter[property_id][]=${propertyId}`);
  }

  forUnit(unitId: number): this {
    return this.withExtra(`&filter[unit_id]=${unitId}`);
  }

  forStatus(status: TcTransactionStatus): this {
    return this.withExtra(`&filter[status]=${status}`);
  }

  forCategory(category: TcTransactionCategory): this {
    return this.withExtra(`&filter[category][]=${category}`);
  }

  sortByDateDescending(): this {
    return this.withExtra("&sort=-date,-id");
  }
}

export class LeasesSource extends PaginatedSource<TcLease> {
  onlyActive(): this {
    return this.withExtra("&filter[lease_status][]=active");
  }

  /**
   * Future leases (lease_status 1) - renewals and not-yet-started leases. These
   * do NOT appear under onlyActive(), so a renewal tracker must ask for them
   * explicitly. Verified live: `filter[lease_status][]=future` returns only
   * lease_status:1 records.
   */
  onlyFuture(): this {
    return this.withExtra("&filter[lease_status][]=future");
  }

  forProperty(propertyId: number): this {
    return this.withExtra(`&filter[property_id][]=${propertyId}`);
  }

  // NOTE: there is intentionally no forTenant() here. `filter[tenant_id]` /
  // `filter[user_client_id]` on /leases is unreliable - it returns records that
  // do not belong to the tenant - so scope leases by unit (forUnit) instead and
  // match the tenant client-side on user_client_id.
  forUnit(unitId: number): this {
    return this.withExtra(`&filter[unit_id]=${unitId}`);
  }
}
