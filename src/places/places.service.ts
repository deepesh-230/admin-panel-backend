import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  PLACES_AUTOCOMPLETE_TTL_MS,
  PLACES_DETAILS_TTL_MS,
  placesCache,
} from '../common/utils/ttl-cache';
import {
  getPlacesUsageSummary,
  recordPlacesUsage,
  type PlacesSku,
} from './places-usage';

type AutocompleteResponse = {
  status: string;
  predictions?: {
    place_id: string;
    description: string;
    types?: string[];
  }[];
  error_message?: string;
};

type AddressComponent = {
  long_name: string;
  short_name: string;
  types: string[];
};

type PlaceDetailsResponse = {
  status: string;
  result?: {
    formatted_address?: string;
    name?: string;
    geometry?: { location?: { lat: number; lng: number } };
    address_components?: AddressComponent[];
  };
  error_message?: string;
};

const LOCAL_ADDRESS_TYPES = new Set([
  'street_address',
  'route',
  'premise',
  'subpremise',
  'street_number',
  'locality',
  'sublocality',
  'sublocality_level_1',
  'sublocality_level_2',
  'neighborhood',
  'establishment',
  'point_of_interest',
  'postal_code',
]);

@Injectable()
export class PlacesService {
  private readonly logger = new Logger(PlacesService.name);

  constructor(private readonly config: ConfigService) {}

  private getApiKey() {
    const key = (
      this.config.get<string>('GOOGLE_MAPS_API_KEY') ||
      process.env.GOOGLE_MAPS_API_KEY ||
      ''
    ).trim();
    if (!key) {
      throw new ServiceUnavailableException(
        'Google Maps API key is not configured',
      );
    }
    return key;
  }

  private track(
    sku: PlacesSku,
    action: string | undefined,
    cacheHit: boolean,
  ) {
    try {
      recordPlacesUsage({ sku, action, cacheHit });
      if (!cacheHit) {
        this.logger.log(
          JSON.stringify({
            type: 'google_places',
            sku,
            action: action || 'unknown',
            cacheHit: false,
          }),
        );
      }
    } catch {
      // never fail a Places request because of metrics
    }
  }

  private isRegionOnlyPrediction(types: string[] = []) {
    if (!types.length) return false;
    const hasLocalDetail = types.some((type) => LOCAL_ADDRESS_TYPES.has(type));
    if (hasLocalDetail) return false;
    return types.some(
      (type) =>
        type === 'administrative_area_level_1' ||
        type === 'country' ||
        type === 'administrative_area_level_2',
    );
  }

  private component(components: AddressComponent[], ...types: string[]) {
    return components.find((c) => types.some((t) => c.types.includes(t)))
      ?.long_name;
  }

  usageSummary(daysBack = 7) {
    return getPlacesUsageSummary(daysBack);
  }

  async autocomplete(
    query: string,
    opts?: { sessionToken?: string; action?: string },
  ) {
    const trimmed = query.trim();
    if (trimmed.length < 2) return [];

    const cacheKey = `ac:${trimmed.toLowerCase()}`;
    const cached =
      placesCache.get<{ placeId: string; description: string }[]>(cacheKey);
    if (cached) {
      this.track('autocomplete', opts?.action, true);
      return cached;
    }

    const params = new URLSearchParams({
      input: trimmed,
      key: this.getApiKey(),
      components: 'country:in',
    });
    if (opts?.sessionToken?.trim()) {
      params.set('sessiontoken', opts.sessionToken.trim());
    }

    const response = await fetch(
      `https://maps.googleapis.com/maps/api/place/autocomplete/json?${params}`,
    );
    if (!response.ok) {
      throw new BadRequestException('Place search failed');
    }

    const data = (await response.json()) as AutocompleteResponse;
    this.track('autocomplete', opts?.action, false);

    if (data.status === 'ZERO_RESULTS') return [];
    if (data.status !== 'OK') {
      throw new BadRequestException(
        data.error_message || `Place search failed (${data.status})`,
      );
    }

    const results = (data.predictions ?? [])
      .filter((p) => !this.isRegionOnlyPrediction(p.types))
      .slice(0, 8)
      .map((p) => ({
        placeId: p.place_id,
        description: p.description,
      }));
    placesCache.set(cacheKey, results, PLACES_AUTOCOMPLETE_TTL_MS);
    return results;
  }

  async details(
    placeId: string,
    fallbackLabel?: string,
    opts?: { sessionToken?: string; action?: string },
  ) {
    if (!placeId.trim()) {
      throw new BadRequestException('placeId is required');
    }

    const cacheKey = `dt:${placeId.trim()}`;
    const cached = placesCache.get<Record<string, unknown>>(cacheKey);
    if (cached) {
      this.track('details', opts?.action, true);
      return cached;
    }

    const params = new URLSearchParams({
      place_id: placeId.trim(),
      fields: 'geometry,formatted_address,address_components,name',
      key: this.getApiKey(),
    });
    if (opts?.sessionToken?.trim()) {
      params.set('sessiontoken', opts.sessionToken.trim());
    }

    const response = await fetch(
      `https://maps.googleapis.com/maps/api/place/details/json?${params}`,
    );
    if (!response.ok) {
      throw new BadRequestException('Could not load place details');
    }

    const data = (await response.json()) as PlaceDetailsResponse;
    this.track('details', opts?.action, false);

    const location = data.result?.geometry?.location;
    if (data.status !== 'OK' || !location) {
      throw new BadRequestException(
        data.error_message || 'Could not load place details',
      );
    }

    const components = data.result?.address_components || [];
    const address =
      data.result?.formatted_address?.trim() ||
      data.result?.name?.trim() ||
      fallbackLabel?.trim() ||
      '';
    const city =
      this.component(components, 'locality') ||
      this.component(
        components,
        'sublocality_level_1',
        'sublocality',
        'neighborhood',
      ) ||
      undefined;
    const stateName = this.component(components, 'administrative_area_level_1');
    const pincode = this.component(components, 'postal_code');

    const result = {
      label: address,
      address,
      latitude: location.lat,
      longitude: location.lng,
      city,
      stateName,
      pincode,
    };
    placesCache.set(cacheKey, result, PLACES_DETAILS_TTL_MS);
    return result;
  }

  /**
   * Resolve lat/lng from a free-text address (India). Returns null when nothing matches.
   */
  async geocode(
    query: string,
    opts?: { action?: string },
  ): Promise<{
    latitude: number;
    longitude: number;
    address?: string;
    city?: string;
    stateName?: string;
    pincode?: string;
  } | null> {
    const trimmed = query.trim();
    if (trimmed.length < 3) return null;

    const cacheKey = `geo:${trimmed.toLowerCase()}`;
    const cached = placesCache.get<{
      latitude: number;
      longitude: number;
      address?: string;
      city?: string;
      stateName?: string;
      pincode?: string;
    } | null>(cacheKey);
    if (cached !== undefined) {
      this.track('geocode', opts?.action || 'bulk_import', true);
      return cached;
    }

    const params = new URLSearchParams({
      address: trimmed,
      key: this.getApiKey(),
      components: 'country:IN',
    });

    const response = await fetch(
      `https://maps.googleapis.com/maps/api/geocode/json?${params}`,
    );
    if (!response.ok) {
      placesCache.set(cacheKey, null, PLACES_AUTOCOMPLETE_TTL_MS);
      return null;
    }

    const data = (await response.json()) as {
      status: string;
      results?: {
        formatted_address?: string;
        geometry?: { location?: { lat: number; lng: number } };
        address_components?: AddressComponent[];
      }[];
    };
    this.track('geocode', opts?.action || 'bulk_import', false);

    const first = data.results?.[0];
    const location = first?.geometry?.location;
    if (data.status !== 'OK' || !location) {
      placesCache.set(cacheKey, null, PLACES_AUTOCOMPLETE_TTL_MS);
      return null;
    }

    const components = first?.address_components || [];
    const result = {
      latitude: location.lat,
      longitude: location.lng,
      address: first?.formatted_address,
      city:
        this.component(components, 'locality') ||
        this.component(
          components,
          'sublocality_level_1',
          'sublocality',
          'neighborhood',
        ) ||
        undefined,
      stateName: this.component(components, 'administrative_area_level_1'),
      pincode: this.component(components, 'postal_code'),
    };
    placesCache.set(cacheKey, result, PLACES_DETAILS_TTL_MS);
    return result;
  }
}
