"""Local input checks and stable serialisation for numerical services."""
import hashlib
import json
import math

from .inventory import Invalid


def require(condition, message):
    if not condition:
        raise Invalid(message)


def label(value, maximum):
    require(isinstance(value, str) and 0 < len(value.strip()) <= maximum,
            'النص مطلوب أو يتجاوز الحد')
    return value.strip()


def valid_number(value, low, high, *, integer=False):
    require(type(value) in (int,float) and low <= value <= high and math.isfinite(value),
            'قيمة رقمية مفقودة أو خارج النطاق')
    require(not integer or int(value)==value, 'القيمة يجب أن تكون عدداً صحيحاً')
    return int(value) if integer else value


def dump(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(',', ':'))


def digest(value):
    return hashlib.sha256(value).hexdigest()
