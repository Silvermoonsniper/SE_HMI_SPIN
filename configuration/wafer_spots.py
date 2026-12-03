"""Update individual spots in the sample changer's SECoP configuration."""

import json
import re
from threading import Lock

from frappy.client import SecopClient
from pydantic import BaseModel, Field, FiniteFloat


POSITION = re.compile(r'measurement_position_([1-9][0-9]*)')
CONFIGURATION_WRITE_LOCK = Lock()


class SpotFields(BaseModel):
    label: str | None = Field(default=None, min_length=1, max_length=100)
    measurement_protocol: dict | None = None


class Coordinates(BaseModel):
    x: FiniteFloat
    y: FiniteFloat
    z: FiniteFloat


class WaferSpotWrite(SpotFields):
    device: str
    wafer_id: str
    position: str | None = None
    coordinates: Coordinates | None = None
    expected: SpotFields = Field(default_factory=SpotFields)


class SpotConflict(ValueError):
    """The requested change conflicts with the latest node configuration."""


def _update_position(configuration, update):
    """Merge only the specified spot fields into the freshly read configuration."""
    positions = configuration.get(update.wafer_id, {}).get('measurement_positions')
    if not isinstance(positions, dict):
        raise SpotConflict('This wafer is no longer in the sample changer configuration.')

    changes = update.model_dump(exclude_unset=True, include={'label', 'measurement_protocol'})
    if 'label' in changes:
        label = (changes['label'] or '').strip()
        if not label:
            raise ValueError('Enter a spot name.')
        changes['label'] = label
    if changes.get('measurement_protocol') == {'techniques': []}:
        changes['measurement_protocol'] = None

    def label_for(key):
        return positions[key].get('label', f'{update.wafer_id}_{key}')

    position = update.position
    if position is None:
        if update.coordinates is None or 'label' not in changes:
            raise ValueError('A spot name and X, Y, Z coordinates are required for a new spot.')
        proposed = {'coordinates': update.coordinates.model_dump(), 'measurement_protocol': None, **changes}
        for key, spot in positions.items():
            if label_for(key).casefold() == label.casefold():
                if spot == proposed:
                    return key, False
                raise SpotConflict('This wafer already has a spot with that name.')
        last_number = max((int(match[1]) for key in positions if (match := POSITION.fullmatch(key))), default=0)
        position = f'measurement_position_{last_number + 1}'
        positions[position] = proposed
        return position, True

    current = positions.get(position)
    if not isinstance(current, dict):
        raise SpotConflict('This spot is no longer in the sample changer configuration.')
    effective = {'label': label_for(position), 'measurement_protocol': current.get('measurement_protocol')}
    expected = update.expected.model_dump(exclude_unset=True)
    for field, value in changes.items():
        if field in expected and effective[field] != expected[field] and effective[field] != value:
            raise SpotConflict('This spot changed on the sample changer. Reopen it and apply the edits again.')
    if 'label' in changes and any(key != position and label_for(key).casefold() == label.casefold() for key in positions):
        raise SpotConflict('This wafer already has a spot with that name.')
    if all(effective[field] == value for field, value in changes.items()):
        return position, False
    current.update(changes)
    return position, True


def write_wafer_spot(backend, update):
    addresses = getattr(backend, '_runtime_device_addrs', {})
    addr = addresses.get(update.device)
    devices = getattr(backend, '_runtime_node_configs', {}).get(addr, {}).get('devices', {})
    if not addr or devices.get(update.device, {}).get('module') != 'storage':
        raise ValueError('The selected sample changer storage module is unavailable.')

    with CONFIGURATION_WRITE_LOCK:
        client = SecopClient(addr)
        try:
            client.connect()
            parameter = 'wafer_configuration'
            info = client.modules.get('storage', {}).get('parameters', {}).get(parameter, {})
            if info.get('readonly', True):
                raise ValueError('The sample changer does not expose a writable wafer_configuration parameter.')
            item = client.readParameter('storage', parameter)
            error = getattr(item, 'readerror', None)
            if error:
                raise error
            configuration = json.loads(item.value)
            position, changed = _update_position(configuration, update)
            if changed:
                item = client.setParameter('storage', parameter, json.dumps(configuration, ensure_ascii=False))
            return {'status': 'ok', 'position': position, 'configuration': item.value}
        finally:
            client.disconnect()
