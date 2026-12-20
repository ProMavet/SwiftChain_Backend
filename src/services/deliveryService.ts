/**
 * @deprecated Use `src/services/delivery.service.ts` for the canonical delivery
 * service. This module remains only for the legacy ETA/QR compatibility route.
 */

import { Delivery } from '../models/Delivery';
import { ETARequest } from './providers/routingProvider';
import type { IRoutingProvider } from './providers/routingProvider';
import { routingService } from './routingService';
import { deliveryQrService } from './deliveryQrService';
import type { GenerateHandoffQrOptions, HandoffQrCodeResult } from './deliveryQrService';

interface DeliveryETARequest {
  deliveryId: string;
}

interface DeliveryETAResponse {
  deliveryId: string;
  status: string;
  pickup: {
    address: string;
    coordinates: { lat: number; lng: number };
  };
  dropoff: {
    address: string;
    coordinates: { lat: number; lng: number };
  };
  eta: {
    estimatedMinutes: number;
    distanceKm: number;
    durationText: string;
    distanceText: string;
  };
}

class DeliveryService {
  private readonly routing: IRoutingProvider;

  constructor(routing: IRoutingProvider = routingService) {
    this.routing = routing;
  }

  async calculateDeliveryETA(request: DeliveryETARequest): Promise<DeliveryETAResponse> {
    const delivery = await Delivery.findOne({ deliveryId: request.deliveryId });

    if (!delivery) {
      throw new Error(`Delivery with ID ${request.deliveryId} not found`);
    }

    if (
      !delivery.pickupCoordinates ||
      !delivery.dropoffCoordinates ||
      delivery.pickupCoordinates.lat == null ||
      delivery.pickupCoordinates.lng == null ||
      delivery.dropoffCoordinates.lat == null ||
      delivery.dropoffCoordinates.lng == null
    ) {
      throw new Error('Delivery does not have complete coordinates');
    }

    const routingRequest: ETARequest = {
      pickup: {
        lat: delivery.pickupCoordinates.lat,
        lng: delivery.pickupCoordinates.lng,
      },
      dropoff: {
        lat: delivery.dropoffCoordinates.lat,
        lng: delivery.dropoffCoordinates.lng,
      },
      travelMode: 'driving',
    };

    const etaResult = await this.routing.calculateETA(routingRequest);

    delivery.distance = etaResult.distance * 1000;
    delivery.estimatedDuration = etaResult.estimatedTime * 60;
    await delivery.save();

    return {
      deliveryId: delivery.deliveryId,
      status: delivery.status,
      pickup: {
        address: delivery.pickupCoordinates.address,
        coordinates: {
          lat: delivery.pickupCoordinates.lat,
          lng: delivery.pickupCoordinates.lng,
        },
      },
      dropoff: {
        address: delivery.dropoffCoordinates.address,
        coordinates: {
          lat: delivery.dropoffCoordinates.lat,
          lng: delivery.dropoffCoordinates.lng,
        },
      },
      eta: {
        estimatedMinutes: etaResult.estimatedTime,
        distanceKm: etaResult.distance,
        durationText: etaResult.durationText,
        distanceText: etaResult.distanceText,
      },
    };
  }

  /**
   * Generates a QR code for delivery handoff verification.
   *
   * Delegates to deliveryQrService (issue #380) so this legacy path
   * enforces the same TTL, pre-verification-only regeneration, atomic
   * invalidation of the prior token, and audit logging — and persists
   * the token hash verification depends on.
   */
  async generateHandoffQrCode(
    deliveryId: string,
    options?: GenerateHandoffQrOptions,
  ): Promise<HandoffQrCodeResult> {
    return deliveryQrService.generateHandoffQrCode(deliveryId, options);
  }
}

export const deliveryService = new DeliveryService();
