import { Controller, Get, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { RoleName } from '@prisma/client';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AutocompleteQueryDto, DetailsQueryDto } from './dto/places-query.dto';
import { PlacesService } from './places.service';

@Controller('places')
export class PlacesController {
  constructor(private readonly placesService: PlacesService) {}

  /** Public so register / pre-login location search still works. Soft-throttled. */
  @Public()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get('autocomplete')
  autocomplete(@Query() query: AutocompleteQueryDto) {
    return this.placesService.autocomplete(query.q, {
      sessionToken: query.sessionToken,
      action: query.action,
    });
  }

  @Public()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get('details')
  details(@Query() query: DetailsQueryDto) {
    return this.placesService.details(query.placeId, query.fallback, {
      sessionToken: query.sessionToken,
      action: query.action,
    });
  }

  @Roles(RoleName.ADMIN, RoleName.STATE_ADMIN)
  @Get('usage')
  usage() {
    return this.placesService.usageSummary(7);
  }
}
