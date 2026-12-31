from importlib.metadata import version

from kyora import _native


def test_the_native_module_belongs_to_this_package() -> None:
    assert _native.__version__ == version("kyora")
