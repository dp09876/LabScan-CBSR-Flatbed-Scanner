import re


DEFAULT_SCAN_DPI_LIST = [300]

SCANNER_PROFILES = [
    {
        'name': 'EPSON V39',
        'dpi_list': [300],
        'matches': (
            lambda normalized: 'epson' in normalized and 'v39' in normalized,
        ),
    },
]


def normalize_scanner_name(scanner_name):
    return re.sub(r'[^a-z0-9]+', '', str(scanner_name or '').lower())


def get_scanner_profile(scanner_name):
    normalized = normalize_scanner_name(scanner_name)

    for profile in SCANNER_PROFILES:
        if any(match(normalized) for match in profile['matches']):
            return profile

    return None


def get_default_scan_dpis(scanner_name):
    profile = get_scanner_profile(scanner_name)
    if profile:
        return list(profile['dpi_list'])

    return list(DEFAULT_SCAN_DPI_LIST)
