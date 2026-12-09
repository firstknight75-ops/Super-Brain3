"""Versioned B24 tabular Hijri calendar hints."""


HIJRI_MARKS_VERSION = 'tabular-arithmetic-v1'

HIJRI_MARKS_SOURCE = ('تقويم جدولي حسابي (دورة الثلاثين) بفارق يوم محتمل عن الرؤية — '
                      'علامة خارجية للعرض والقراءة؛ وتدخل كمتغير خارجي في المرشح '
                      'occasion_adj فقط (قرار B15 P1-6)، لا في النماذج الأساسية الخمسة')

_HIJRI_EPOCH_JD = 1948440  # 1 Muharram 1 AH (civil tabular, 622-07-16 Julian)

_LEAP_YEARS_IN_CYCLE = {2, 5, 7, 10, 13, 16, 18, 21, 24, 26, 29}

_MONTH_LENS = [30, 29, 30, 29, 30, 29, 30, 29, 30, 29, 30, 29]

def _hijri_to_jd(h_year, h_month, h_day):
    def year_len(y):
        return 355 if (((y - 1) % 30) + 1) in _LEAP_YEARS_IN_CYCLE else 354
    lens = list(_MONTH_LENS)
    lens[11] = 30 if ((((h_year - 1) % 30) + 1) in _LEAP_YEARS_IN_CYCLE) else 29
    jd = _HIJRI_EPOCH_JD + sum(year_len(y) for y in range(1, h_year))
    jd += sum(lens[:h_month - 1]) + (h_day - 1)
    return jd

def _jd_to_iso(jd):
    """Fliegel–Van Flandern: Julian Day Number → Gregorian ISO date."""
    import datetime
    l = jd + 68569
    n = (4 * l) // 146097
    l -= (146097 * n + 3) // 4
    i = (4000 * (l + 1)) // 1461001
    l -= (1461 * i) // 4 - 31
    j = (80 * l) // 2447
    day = l - (2447 * j) // 80
    l = j // 11
    month = j + 2 - 12 * l
    year = 100 * (n - 49) + i + l
    return datetime.date(year, month, day).isoformat()

def hijri_marks(years):
    """Ramadan/Eid marks (ISO date) falling inside the given Gregorian years:
    1 Ramadan, 1 Shawwal (Eid al-Fitr), 10 Dhu al-Hijjah (Eid al-Adha)."""
    marks = []
    for h_year in (1445, 1446, 1447, 1448, 1449, 1450, 1451, 1452):
        for name, month, day in (('بداية رمضان', 9, 1), ('عيد الفطر', 10, 1),
                                 ('عيد الأضحى', 12, 10)):
            date = _jd_to_iso(_hijri_to_jd(h_year, month, day))
            if int(date[:4]) in years:
                marks.append({'name': name, 'date': date, 'hijri_year': h_year,
                              'version': HIJRI_MARKS_VERSION, 'source': HIJRI_MARKS_SOURCE,
                              'disclaimer': 'تقريب جدولي — لا يُستخدم إلا علامة خارجية'})
    return sorted(marks, key=lambda m: m['date'])
