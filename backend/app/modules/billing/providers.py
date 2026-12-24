"""Payment provider contracts. All monetary values are integer minor units.

Providers receive immutable order/config snapshots from the billing service.
Evidence is authenticated provider data, not permission to credit: the service
must also compare the saved order, amount, currency and payment identity.
"""

from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime
from typing import Literal, Protocol

from app.core.errors import ProviderError
from app.core.localization import display, msg

# QR paths are UTF-8 payloads; keep the limit below the encoder's byte capacity.
MAX_CHECKOUT_QR_BYTES = 2048

__all__ = [
    "MAX_CHECKOUT_QR_BYTES",
    "Checkout",
    "CheckoutRequest",
    "PaymentEvidence",
    "ReviewNotice",
    "Provider",
    "ProviderError",
    "RefundEvidence",
    "get_provider",
    "provider_catalog",
    "validate_provider_config",
]


@dataclass(frozen=True)
class CheckoutRequest:
    order_id: str
    amount_minor: int
    currency: str
    title: str
    success_url: str
    cancel_url: str
    webhook_url: str
    expires_at: datetime
    client_ip: str | None = None
    is_mobile: bool = False


@dataclass(frozen=True)
class Checkout:
    provider_order_id: str
    checkout_url: str | None = None
    qr_payload: str | None = None


@dataclass(frozen=True)
class PaymentEvidence:
    order_id: str
    state: Literal["pending", "paid", "expired"]
    provider_order_id: str | None = None
    payment_id: str | None = None
    amount_minor: int | None = None
    currency: str | None = None


@dataclass(frozen=True)
class RefundEvidence:
    state: Literal["pending", "succeeded", "failed"]
    provider_refund_id: str | None = None
    amount_minor: int | None = None
    currency: str | None = None


@dataclass(frozen=True)
class ReviewNotice:
    """Authenticated processor event. Never authorizes any movement of funds."""
    kind: str
    reference: str
    payment_id: str
    amount_minor: int
    currency: str
    refund_id: str | None = None
    state: str | None = None


class Provider(Protocol):
    def create_checkout(self, order: CheckoutRequest) -> Checkout: ...

    def query_order(
        self, order: CheckoutRequest, provider_order_id: str | None
    ) -> PaymentEvidence: ...

    def close_order(self, order: CheckoutRequest, provider_order_id: str) -> PaymentEvidence: ...

    def verify_webhook(
        self, raw: bytes, headers: Mapping[str, str]
    ) -> PaymentEvidence | ReviewNotice | None: ...

    def create_refund(
        self, order: CheckoutRequest, payment_id: str, refund_id: str, amount_minor: int
    ) -> RefundEvidence: ...

    def query_refund(
        self,
        order: CheckoutRequest,
        payment_id: str,
        refund_id: str,
        provider_refund_id: str | None,
    ) -> RefundEvidence: ...


def provider_catalog() -> list[dict]:
    def field(key: str, label: str, secret: bool = False, *, required: bool = True, **options):
        return {"key": key, "label": label, "secret": secret, "required": required, **options}

    return [
        {
            "kind": "stripe",
            "name": "Stripe Checkout",
            "fields": [
                field("secret_key", display("billing.secretKey"), True),
                field("webhook_secret", display("billing.webhookSecret"), True),
            ],
        },
        {
            "kind": "alipay",
            "name": display("billing.alipayComputerWebsitePayment"),
            "fields": [
                field("app_id", display("billing.appId")),
                field("seller_id", display("billing.paymentMerchantUid")),
                field("app_private_key", display("billing.applicationPrivateKeyPem"), True),
                field("alipay_public_key", display("billing.alipayPublicKeyPem")),
            ],
        },
        {
            "kind": "wechatpay",
            "name": display("billing.wechatPayNative"),
            "fields": [
                field("app_id", display("billing.appIdProviders")),
                field("mch_id", display("billing.merchantNumber")),
                field("merchant_serial", display("billing.merchantApiCertificateSerialNumber")),
                field("merchant_private_key", display("billing.merchantApiPrivateKeyPem"), True),
                field("api_v3_key", display("billing.apiV3Key"), True),
                field("platform_public_key_id", display("billing.wechatPayPublicKeyId")),
                field("platform_public_key", display("billing.wechatPayPublicKeyPem")),
            ],
        },
        {
            "kind": "easypay",
            "name": display("billing.easyPay"),
            "fields": [
                field("api_base", display("billing.gatewayHttpsAddress")),
                field("pid", display("billing.merchantIdPid")),
                field("pkey", display("billing.merchantKeyKey"), True),
                field(
                    "payment_type",
                    display("billing.paymentMethod"),
                    default="alipay",
                    options=[
                        {"value": "alipay", "label": display("billing.alipay")},
                        {"value": "wxpay", "label": display("billing.wechatPay")},
                    ],
                ),
                field(
                    "payment_mode",
                    display("billing.checkoutMethod"),
                    default="qrcode",
                    options=[
                        {
                            "value": "qrcode",
                            "label": display("billing.orderInterfaceQrCodeRedirect"),
                        },
                        {"value": "popup", "label": display("billing.jumpToPaymentCounter")},
                    ],
                ),
                field("channel_id", display("billing.specifyChannelId"), required=False),
                field(
                    "refund_success_code",
                    display("billing.successfulRefundReturnCode"),
                    required=False,
                    default="1",
                    options=[
                        {"value": "1", "label": display("billing.label1DefaultForYizhip")},
                        {
                            "value": "0",
                            "label": display(
                                "billing.label0AccordingToServiceProviderSDocumentation"
                            ),
                        },
                    ],
                ),
            ],
        },
    ]


def validate_provider_config(kind: str, config: dict[str, str]) -> None:
    catalog = next((item for item in provider_catalog() if item["kind"] == kind), None)
    if catalog is None:
        raise ProviderError(msg('billing.thisPaymentMethodIsNotSupported'))
    keys = {field["key"] for field in catalog["fields"]}
    required = {field["key"] for field in catalog["fields"] if field["required"]}
    if not isinstance(config, dict) or not required <= set(config) <= keys:
        raise ProviderError(
            msg("billing.paymentChannelConfigurationFieldsAreIncompleteOrContainUnknown")
        )
    if any(
        not isinstance(value, str) or not value.strip() or len(value) > 16384
        for value in config.values()
    ):
        raise ProviderError(msg('billing.invalidPaymentChannelConfigurationFormat'))
    if kind == "stripe":
        from .stripe_provider import validate_stripe_config

        validate_stripe_config(config)
    elif kind == "alipay":
        from .alipay_provider import validate_alipay_config

        validate_alipay_config(config)
    elif kind == "easypay":
        from .easypay_provider import validate_easypay_config

        validate_easypay_config(config)
    else:
        from .wechatpay_provider import validate_wechatpay_config

        validate_wechatpay_config(config)


def get_provider(kind: str, config: dict[str, str]) -> Provider:
    validate_provider_config(kind, config)
    if kind == "stripe":
        from .stripe_provider import StripeProvider

        return StripeProvider(config)
    if kind == "alipay":
        from .alipay_provider import AlipayProvider

        return AlipayProvider(config)
    if kind == "easypay":
        from .easypay_provider import EasyPayProvider

        return EasyPayProvider(config)
    from .wechatpay_provider import WeChatPayProvider

    return WeChatPayProvider(config)
