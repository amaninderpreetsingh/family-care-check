"""One spelling for each city. The agencies' files have typos, short forms and cut-off names.

Every page builder should show `city_name(state, city)`, or a home is missing from its city's page.
build_index reports new spellings that look wrong: check them, then add them here.
"""

import re
import unicodedata

# From the CDSS and Medicare files of December 2026. Keys are normalized, one city per line.
SPELLINGS = {
    "ca": {
        "Anaheim": ["ananheim"],
        "Bermuda Dunes": ["bermudas dunes"],
        "Campbell": ["cambell"],
        "Carmichael": ["carmichall"],
        "Cathedral City": ["cathedral way"],
        "Chula Vista": ["chulavista"],
        "Citrus Heights": ["citrus height"],
        "Concord": ["conord"],
        "Escondido": ["esondido"],
        "Fairfield": ["fairfiled"],
        "Fountain Valley": ["foujtain valley", "fountian valley"],
        "Fresno": ["fresn0"],
        "Granada Hills": ["grandada hills"],
        "La Canada Flintridge": ["la canada"],
        "Lake View Terrace": ["lakeview terrace"],
        "Menifee": ["mnifee"],
        "Mission Viejo": ["misison viejo", "mission veiejo"],
        "Monterey Park": ["monterery park"],
        "Mountain View": ["mt view"],
        "North Hollywood": ["n hollywood", "noho"],
        "Northridge": ["north ridge"],
        "Panorama City": ["panorama"],
        "Rancho Mirage": ["rnacho mirage"],
        "Rancho Palos Verdes": ["racho palos verdes", "rancho palos verde"],
        "Rancho Santa Margarita": ["rancho santa margari"],
        "Richmond": ["san pablo drive"],
        "Rohnert Park": ["rohner park"],
        "Rolling Hills Estates": ["rolling hills estate"],
        "Roseville": ["placer one"],
        "Sacramento": ["sacramneto"],
        "South San Francisco": ["s san francisco"],
        "Suisun City": ["suisin city", "suisun"],
        "Sun Valley": ["sunvalley"],
        "Van Nuys": ["van nuts"],
        "Victorville": ["victrville"],
        "Visalia": ["isalia"],
        "West Covina": ["w covina"],
        "Westlake Village": ["westlake"],
        "Westminster": ["westminister"],
    },
    "il": {"St. Charles": ["saint charles"]},
    "oh": {"St. Marys": ["saint marys"]},
    "pa": {"St. Marys": ["saint marys"]},
    "sc": {"Mount Pleasant": ["mt pleasant"]},
    "vt": {"St. Albans": ["saint albans"]},
}
_RIGHT = {
    (state, wrong): right
    for state, cities in SPELLINGS.items()
    for right, spellings in cities.items()
    for wrong in spellings
}


def city_name(state: str, city: str) -> str:
    """The city's usual name, or `city` as it is."""
    return _RIGHT.get((state, normalize(city)), city)


def normalize(text: str) -> str:
    """The twin of normalizeText in src/lib/db/pages.ts. PlaceLookup.norm allows plain letters only."""
    plain = "".join(c for c in unicodedata.normalize("NFD", text) if not unicodedata.combining(c))
    return re.sub("[^a-z0-9]+", " ", re.sub("['’‘`]", "", plain).lower()).strip()
