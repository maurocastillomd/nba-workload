"""Runs the real page on the committed snapshot."""
from datetime import date
from pathlib import Path

import pytest
from streamlit.testing.v1 import AppTest

APP = Path(__file__).resolve().parents[1] / "app.py"


@pytest.fixture()
def app():
    page = AppTest.from_file(str(APP), default_timeout=60).run()
    assert not page.exception
    return page


def test_search_finds_a_name_typed_without_its_accents(app):
    app.sidebar.text_input[0].set_value("jokic").run()
    assert not app.exception
    assert "Jokić" in app.dataframe[0].value["Player"].iloc[0]


@pytest.mark.parametrize("typed", ["(", "[", "nobody by this name"])
def test_a_search_with_no_match_does_not_break_the_page(app, typed):
    app.sidebar.slider[0].set_value(date(2025, 10, 21))
    app.sidebar.text_input[0].set_value(typed).run()
    assert not app.exception
    assert "No players match" in app.info[0].value
